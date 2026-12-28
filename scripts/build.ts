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
  BOARD_HTML_GROWTH_WARN_BYTES,
  BOARD_HTML_GROWTH_WARN_RATIO,
  BOARD_HTML_MINIFIED_BASELINE_BYTES,
  BOARD_HTML_SOFT_WARN_BYTES,
  MAX_BOARD_HTML_BYTES,
  MAX_RUNTIME_BUNDLE_BYTES,
  RUNTIME_FORBIDDEN_TOKENS,
  RUNTIME_REQUIRED_TOKENS,
  assertBoardHtmlIsolation,
  assertNodeBundleIsolation,
  evaluateBoardHtmlSizeAdvisory,
  normalizePosix,
  type BoardHtmlSizeAdvisory,
} from './build-guards.ts';
import {
  FORBIDDEN_BUNDLE_PATHS,
  FORBIDDEN_README_TOKENS,
  MCP_SERVER_CONFIG_SPEC,
  PLUGIN_JSON_ALLOWED_KEYS,
  PLUGIN_METADATA,
  RELEASE_BUNDLE_FILES,
} from './bundle-manifest.ts';
import { checkVersionSync, readCanonicalSuggestedPrompts } from './version.ts';

export {
  BOARD_HTML_GROWTH_WARN_BYTES,
  BOARD_HTML_GROWTH_WARN_RATIO,
  BOARD_HTML_MINIFIED_BASELINE_BYTES,
  BOARD_HTML_SOFT_WARN_BYTES,
  MAX_BOARD_HTML_BYTES,
  MAX_RUNTIME_BUNDLE_BYTES,
  assertBoardHtmlIsolation,
  assertNodeBundleIsolation,
  evaluateBoardHtmlSizeAdvisory,
  type BoardHtmlSizeAdvisory,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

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
  readonly boardHtmlAdvisory: BoardHtmlSizeAdvisory | null;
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
  readonly boardHtmlAdvisory: BoardHtmlSizeAdvisory | null;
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

/** 生成按 profile 规范化的 plugin.json 内容（仅含 8 个规范顶层键，严禁 disabled；suggestedPrompts 单源复用 plugin/plugin.json）。 */
export function buildPluginJson(
  profile: PluginProfile,
  repoRoot: string = REPO_ROOT,
): Record<string, unknown> {
  const identity = resolvePluginIdentity(profile);
  const isNext = profile === 'next';
  const manifest: Record<string, unknown> = {
    name: identity.pluginName,
    displayName: identity.displayName,
    description: isNext
      ? `v${OVERSEER_VERSION} Multi-agent heterogeneous orchestration plugin for Antigravity Desktop (clean-room next channel).`
      : `v${OVERSEER_VERSION} Multi-agent heterogeneous orchestration plugin for Antigravity Desktop.`,
    version: OVERSEER_VERSION,
    author: PLUGIN_METADATA.author,
    homepage: PLUGIN_METADATA.homepage,
    repository: PLUGIN_METADATA.repository,
    suggestedPrompts: [...readCanonicalSuggestedPrompts(repoRoot)],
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
  const toolsConfig: Record<string, { readonly background: 'always' }> = {};
  for (const toolName of MCP_SERVER_CONFIG_SPEC.backgroundTools) {
    toolsConfig[toolName] = { background: 'always' };
  }
  return {
    mcpServers: {
      [identity.mcpServerName]: {
        command: MCP_SERVER_CONFIG_SPEC.command,
        args: [...MCP_SERVER_CONFIG_SPEC.args],
        timeoutSeconds: MCP_SERVER_CONFIG_SPEC.timeoutSeconds,
        tools: toolsConfig,
      },
    },
  };
}

/** 生成随包 README.md（纯净终端用户说明，严禁包含开发期脚本或本机路径）。 */
export function buildBundledReadme(profile: PluginProfile = 'release'): string {
  const identity = resolvePluginIdentity(profile);
  const tag = `v${OVERSEER_VERSION}`;
  const repo = PLUGIN_METADATA.repository;
  const readme = [
    `# ${identity.displayName}（Windows · ${tag}）`,
    '',
    `你正在查看已安装的 **${identity.displayName}（OVSR）** 纯静态插件包（服务端运行期零 \`node_modules\`，仅依赖 Node.js \`>=22.13.0\` 内置模块）。启用后即可在 **Antigravity Desktop** 对话中指挥 Antigravity、OpenAI Codex 与 Hermes Agent 协同工作。`,
    '',
    '## 快速开始',
    '',
    `1. **启用插件**：打开 Antigravity Desktop → **Installed** 页面，确认 **${identity.displayName}** 版本为 \`${tag}\` 并启用。`,
    '2. **只读自检**：在对话中输入：*“打开 OVSR 看板，看看哪些 Worker 可用，先不派任务。”*（首次安装时历史项目为空属正常）。',
    '3. **开始协作**：怎么顺口怎么说，不用背术语——OVSR 会按上下文判断走哪种方式（拿不准会问你）：',
    '   - **本窗派发（Worker / Case）**：*“派一个 worker，只读定位这个报错的根因。”* / *“用 OVSR 修一下这个问题，配套一次独立盲审。”* / *“开个沙龙，让 AGY 和 Codex 讨论下这两个方案。”*',
    '   - **另开派生（平级 OVSR 会话）**：*“派一个平级 OVSR 查下这个模块，我切过去跟它聊。”*（独立上下文，可自己再派 Worker）',
    '   - **窗内临时子代理（`subagent`）**：*“叫个子代理查下启动命令，不进 OVSR。”*',
    '',
    '## 运行环境、目录清单与数据位置',
    '',
    '- **运行环境**：Windows + Antigravity Desktop + **Node.js `>= 22.13.0`**（支持内置 `node:sqlite` 与 ESM，无需另装 npm 依赖）。',
    `- **数据目录**：\`%USERPROFILE%\\.gemini\\antigravity\\plugin_data\\${identity.pluginName}\`（保存任务账本 \`overseer-v4.sqlite\`、产物 \`runs-v4/\` 与自定义 \`workers.json\`）。`,
    `- **临时工作树目录**：\`%TEMP%\\${identity.worktreeDirName}\`（与数据目录物理分离，**不包含**在数据目录备份内；有未合入改动的工作现场请单独留存）。`,
    `- **运行标识**：MCP Server \`${identity.mcpServerName}\` · 看板资源 \`${identity.boardResourceUri}\`。`,
    '- **11 文件单层静态包**：`plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/overseer/SKILL.md`、`skills/overseer/workers-config.md`、`runtime/run-mcp.mjs`、`runtime/run-sidecar.mjs`、`dist/board.html`、`README.md`、`LICENSE`、`NOTICE`。',
    '',
    '## 常见问题排查',
    '',
    '| 现象 | 排查方式 |',
    '| :--- | :--- |',
    '| 找不到 OVSR 工具 | 确认在 Antigravity Desktop 主会话中使用，且插件已在 Installed 页面启用（Worker 子代理内部禁止递归调用）。 |',
    '| 看板提示后台离线或启动较慢 | 后台服务按需懒启、空闲自动退出；若持续失败，请执行 `node -v` 确认版本不低于 `22.13.0` 并重启 Desktop。 |',
    '| 派发提示忙碌（`BUSY`） | 同一工作区已有活跃写任务时自动防冲突拦截；等待其完成，或经你明确确认后新建 `worktree` 隔离执行。 |',
    '| 写后断线或超时（`reason:"write_uncertain"`） | 写后断线/超时通常返回 `INTERNAL_ERROR`（个别协议异常可返回 `SIDECAR_OFFLINE`）并附 `reason:"write_uncertain"`；请按返回的 `next` 核实，切勿盲目重投（例如说：*“帮我查下刚才那次操作有没有生效，不要重复派。”*）。 |',
    '| Codex / Hermes 显示不可用 | 未装 Codex 时可纯 AGY 运行；安装 `hermes` CLI 后在 `workers.json` 添加预设或改绑槽位方可使用，缺 CLI 时诚实提示不可用。 |',
    '| 看板无法一键跳转 Codex 会话 | 普通单任务与非盲会诊默认使用临时会话，不落入 Codex 列表；仅显式 `ephemeral: false` 或持久会话支持跳转与续聊。 |',
    '| 出现 `unknown` 遗留占用 | 进程停稳状态未核实时保留占位防误写；人工确认进程已停稳后，按原 `runId` 与最新 `expectedRevision` 执行显式 `release` 清除占位（例如说：*“确认进程已停稳，帮我释放这个遗留占用。”*）。 |',
    '',
    '## 自定义 Worker 与升级说明',
    '',
    '- 编辑数据目录下的 `workers.json`（`schemaVersion: 2`）可新增 Hermes 预设、改绑内置槽位模型/驱动，或配置 `driverPriority`（仅影响目录展示与备选推荐顺序，绝不静默降档或换档），保存即热生效，**无需重启应用**。详见随包手册：[workers-config.md](./skills/overseer/workers-config.md)。',
    `- **安装、升级与回退**：从 \`v4.4.x\` 升级至 \`${tag}\` 或回退时，请务必先收尾任务、停用旧插件并在首次启动新版前完整备份数据目录；完整步骤与环境变量迁移表见同版 [INSTALL.md](${repo}/blob/${tag}/INSTALL.md)。`,
    '',
    '## 安全约定与免责声明',
    '',
    '- **纯竞态内核**：目录访问、文件读写与工具审批归宿主 Harness；插件仅守并发竞态、账本状态真实性、防递归与本地 IPC 防串台，严禁自动 `git merge` / `git push`。',
    `- **开源许可**：MIT License（详见同目录 \`LICENSE\` 与 \`NOTICE\`）；仓库主页：[${repo}](${repo})。`,
    '- **独立第三方项目与商标声明**：AGY Overseer 为社区独立维护的非官方开源项目，与 Google、OpenAI、Anthropic 及 Hermes 等厂商或项目均无隶属、赞助或背书关系；Google、Antigravity、Gemini、OpenAI、Codex、Anthropic、Hermes 及 Model Context Protocol (MCP) 均为其各自所有者的商标或产品名称，此处仅用于兼容性说明。',
    '',
  ].join('\n');

  for (const token of FORBIDDEN_README_TOKENS) {
    if (readme.includes(token)) {
      throw new Error(`[build:README.md] 随包 README 包含禁用开发期令牌：${token}`);
    }
  }
  return readme;
}

/** 生成按 profile 匹配的随包 rules/AGENTS.md（双通道共用 plugin/rules/AGENTS.md 单一真源，按 profile 替换通道标识）。 */
export function buildBundledRulesAgents(
  profile: PluginProfile = 'release',
  repoRoot: string = REPO_ROOT,
): string {
  const sourcePath = path.join(repoRoot, 'plugin', 'rules', 'AGENTS.md');
  const lstat = fs.lstatSync(sourcePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`[build:rules/AGENTS.md] 源文件必须为普通文件且不得为符号链接：${sourcePath}`);
  }
  const raw = fs.readFileSync(sourcePath, 'utf8');
  if (profile === 'next') {
    return raw;
  }

  const nextIdentity = resolvePluginIdentity('next');
  const releaseIdentity = resolvePluginIdentity(profile);
  const rendered = raw
    .replaceAll(nextIdentity.displayName, releaseIdentity.displayName)
    .replaceAll(nextIdentity.worktreeDirName, releaseIdentity.worktreeDirName)
    .replaceAll(nextIdentity.pluginName, releaseIdentity.pluginName)
    .replaceAll(nextIdentity.mcpServerName, releaseIdentity.mcpServerName);

  for (const forbidden of [nextIdentity.mcpServerName, nextIdentity.pluginName]) {
    if (rendered.includes(forbidden)) {
      throw new Error(`[build:rules/AGENTS.md] release 通道规则残留开发通道标识：${forbidden}`);
    }
  }
  return rendered;
}

interface CompiledStaticOutputs {
  readonly mcpCode: string;
  readonly sidecarCode: string;
  readonly boardHtml: string;
  readonly mcpBytes: number;
  readonly sidecarBytes: number;
  readonly boardHtmlBytes: number;
  readonly boardHtmlAdvisory: BoardHtmlSizeAdvisory | null;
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
    absWorkingDir: repoRoot,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    minify,
    write: false,
    metafile: true,
    define: {
      'process.env.NODE_ENV': '"production"',
      __OVSR_BUILD_PROFILE__: JSON.stringify(profile),
    },
  });
  const uiJsOutput = uiResult.outputFiles[0];
  if (!uiJsOutput) {
    throw new Error('[build:board.html] esbuild 未生成浏览器脚本输出。');
  }
  const rawCssText = fs.readFileSync(
    path.join(repoRoot, 'packages', 'ui', 'src', 'board.css'),
    'utf8',
  );
  const cssText = minify
    ? (await esbuild.transform(rawCssText, { loader: 'css', minify: true })).code
    : rawCssText;
  const boardHtml = buildBoardHtmlDocument(profile, cssText, uiJsOutput.text);
  assertBoardHtmlIsolation(boardHtml, uiJsOutput.text, cssText, uiResult.metafile, {
    repoRoot,
    minified: minify,
  });

  const boardHtmlBytes = Buffer.byteLength(boardHtml, 'utf8');
  const boardHtmlAdvisory = minify ? evaluateBoardHtmlSizeAdvisory(boardHtmlBytes) : null;

  return {
    mcpCode,
    sidecarCode,
    boardHtml,
    mcpBytes: Buffer.byteLength(mcpCode, 'utf8'),
    sidecarBytes: Buffer.byteLength(sidecarCode, 'utf8'),
    boardHtmlBytes,
    boardHtmlAdvisory,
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

    writeStagedFile(stagingDir, 'plugin.json', `${JSON.stringify(buildPluginJson(profile, repoRoot), null, 2)}\n`);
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
    boardHtmlAdvisory: outputs.boardHtmlAdvisory,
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
    boardHtmlAdvisory: outputs.boardHtmlAdvisory,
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
  if (result.boardHtmlAdvisory?.level === 'warn' && result.boardHtmlAdvisory.message) {
    console.warn(result.boardHtmlAdvisory.message);
  }
}
