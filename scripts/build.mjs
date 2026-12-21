// 构建脚本：使用 esbuild 打包单文件看板 HTML 与自包含 ESM 运行入口，组装统一静态单层目录 dist/agy-overseer/（零原生编译、零非 node:* 外部依赖）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { ContractError, ERROR_CODES, OVERSEER_VERSION } from '../src/shared/contract.mjs';
import { PLUGIN_NAME, STATIC_BUNDLE_FILES } from './lib/common.mjs';
import { checkVersionSync } from './version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_BOARD_BYTES = 10 * 1024 * 1024;
const MAX_RUNTIME_BUNDLE_BYTES = 16 * 1024 * 1024;
const BUNDLE_LICENSE_BANNER = '/*! AGY Overseer (MIT) - See LICENSE and NOTICE. */';

export const BUNDLE_METADATA = Object.freeze({
  repository: 'https://github.com/Pegaiur/agy-overseer',
});

export { PLUGIN_NAME, STATIC_BUNDLE_FILES };

/**
 * 生成面向最终用户的随包 README.md（开发包 dist/agy-overseer/ 与发行 ZIP 共享同一份，不含开发仓命令与草稿路径）。
 */
export function buildBundledReadme(version = OVERSEER_VERSION) {
  const tag = `v${version}`;
  const repo = BUNDLE_METADATA.repository;
  return `# AGY Overseer（Windows · ${tag}）

你正在查看已安装的 Windows 版 **AGY Overseer**。在 Antigravity Desktop 的 Installed 页面核对插件来源与版本，启用后即可在当前对话中直接使用。

## 快速开始

1. **启用插件**：打开 Antigravity Desktop 的 Installed 页面，确认 AGY Overseer 版本为 \`${tag}\` 并启用。
2. **查看看板**：在对话中输入：*“打开 Overseer 看板并列出当前工作区与 Worker 状态，不要派发任务。”*

> **常用口语示例**：
> - 重度只读溯源：*“用 OVSR 只读溯源刚才引用的历史会话日志和相关代码，汇总已定结论与未决项。”*
> - 并发实施：*“用 OVSR 修好超时后误报成功的问题，兼容现有接口。”*
> - 协作委托与研讨：*“用 OVSR 发起返工盲审闭环或双/多席研讨，只交草稿。”*

## 支持范围

- **平台**：Windows（非 Windows 平台尚未实机验证）
- **运行时**：外置 Node.js >= 22.13.0（内置免标志 \`node:sqlite\`）、Antigravity Desktop
- **运行期依赖**：服务端零 \`node_modules\`，入口为 \`esbuild\` 自包含 ESM，看板为单文件 \`dist/board.html\`
- **数据目录**：由宿主通过 \`PLUGIN_DATA\` / \`--plugin-data\` 注入（存 \`overseer-v4.sqlite\`、Worker 配置与冻结归档 \`runs-v4/\`）
- **临时工作树目录**：\`%TEMP%\\agy-overseer-worktrees\`（与数据目录物理分离；**不包含**在离线数据备份内，有价值的现场须单独保全）

## 常见状态与排障

| 现象 | 排查方向 |
|---|---|
| MCP 零工具 | 确认运行在 Antigravity Desktop 中，且未在 Worker 子代理内递归调用 |
| Sidecar 离线 | Sidecar 按需懒拉起且空闲自动退出，首次发起业务 MCP 调用时将自动启动；若调用后仍离线，请检查数据目录 \`sidecar-ipc.json\` 状态 |
| 派发 / 委托冲突 | 同检出活跃写冲突会返回 \`BUSY\`；新建 \`worktree\` 须经用户明确确认 |
| GPT / Hermes 不可用 | 缺 Codex 仍可按纯 AGY 模式运行；缺 Hermes CLI 时诚实披露 \`available: false / executable_not_found\`（Windows 实机与全链路已验证，默认继承用户 Hermes home 并做会话级隔离） |
| 遗留未核实占用 | \`unknown\` 状态保留原写占位与会话/记忆占位；确认停稳后通过 \`release\` 按原 \`runId\` 显式清除 |

## Worker 配置

- 通过编辑 \`PLUGIN_DATA/workers.json\`（\`schemaVersion: 2\`）可按需为内置 4 槽位覆写 \`adapter\`（\`agy-acp\` / \`codex-gpt\` / \`hermes-acp\`）、增删 \`custom-*\` 预设并设置顶层 \`driverPriority\`（仅影响目录排序与不可用报错 \`alternatives\` 推荐，严禁自动降级换档）。
- Sidecar 对 \`workers.json\` 严格只读并按需热加载；完整字段、示例与 \`workerWarnings\` 排障见随包手册 \`skills/overseer/workers-config.md\`。

## 升级与卸载

- **升级**：先收尾活跃任务与未决委托，停用插件并按需备份数据目录（含匹配 SQLite WAL/SHM，排除 \`sidecar-ipc.json\` 与 \`.config-write.lock\`；**不含**临时工作树），再以新包整体替换插件目录。
- **卸载**：先收尾并停用插件，通过 Desktop Installed 页面或移除插件目录；用户数据默认保留。

## 公开文档与许可

- 同版安装说明：[INSTALL.md](${repo}/blob/${tag}/INSTALL.md)
- 仓库主页：[${repo}](${repo})
- 开源许可：MIT License（详见同目录 \`LICENSE\` 与 \`NOTICE\`）

## 免责声明与商标

- **独立第三方开源项目**：AGY Overseer 为社区独立维护的非官方开源项目，与 Google、OpenAI、Anthropic 及 Hermes 等厂商或项目均无隶属、赞助或背书关系。
- **商标声明**：Google、Antigravity、Gemini、OpenAI、Codex、Anthropic、Hermes 及 Model Context Protocol (MCP) 等名称均为其各自所有者的商标、注册商标或产品名称，此处仅用于兼容性描述。
`;
}

/**
 * 单次调用 esbuild 解析并转换动态 import，供导入安全断言复用，避免重复解析与手写词法剥离。
 */
function parseBundleImports(code, label = 'bundle.mjs') {
  const res = esbuild.buildSync({
    stdin: { contents: code, loader: 'js', sourcefile: label, resolveDir: REPO_ROOT },
    bundle: false,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    supported: { 'dynamic-import': false },
    metafile: true,
    write: false,
    logLevel: 'silent',
  });
  if (res.errors.length > 0 || !res.metafile || res.outputFiles.length === 0) {
    throw new Error(`${label} JS 语法或导入解析失败。`);
  }

  const outMeta = Object.values(res.metafile.outputs)[0];
  const outText = res.outputFiles[0].text;
  return {
    code,
    imports: outMeta?.imports ?? [],
    outText,
    hasToEsm: /^var __toESM = /m.test(outText),
  };
}

function checkOnlyNodeBuiltinImports(parsed, label = 'bundle.mjs') {
  const specifiers = [];
  const violations = [];
  for (const imp of parsed.imports) {
    specifiers.push(imp.path);
    if (!imp.path.startsWith('node:')) {
      violations.push(`${imp.kind} "${imp.path}"`);
    }
  }

  // 当存在动态 import 时，esbuild 会注入 __toESM 并降级为 Promise.resolve().then(() => __toESM(require(<arg>)))
  if (parsed.hasToEsm) {
    const marker = 'Promise.resolve().then(() => __toESM(require(';
    let idx = parsed.outText.indexOf(marker);
    while (idx !== -1) {
      const rest = parsed.outText.slice(idx + marker.length);
      if (!/^"[^"\\]*"\)(?:,\s*1)?\)\)/.test(rest)) {
        const snippet = rest.slice(0, 60).replace(/\s+/g, ' ').trim();
        violations.push(`非字面量动态 import(${snippet})`);
      }
      idx = parsed.outText.indexOf(marker, idx + marker.length);
    }
  }

  if (violations.length > 0) {
    throw new Error(`${label} 检测到非 node:* 外部导入：${violations.join(', ')}`);
  }
  return [...new Set(specifiers)];
}

function checkNoStaticSqliteImport(parsed, label = 'bundle.mjs') {
  const violations = [];
  let needsDynamicDisambiguation = false;
  for (const imp of parsed.imports) {
    if (imp.path !== 'node:sqlite') continue;
    if (imp.kind === 'import-statement' || (!parsed.hasToEsm && imp.kind === 'require-call')) {
      violations.push(`${imp.kind} "${imp.path}"`);
    } else if (parsed.hasToEsm && imp.kind === 'require-call') {
      needsDynamicDisambiguation = true;
    }
  }
  if (violations.length === 0 && needsDynamicDisambiguation) {
    const rawRes = esbuild.buildSync({
      stdin: { contents: parsed.code, loader: 'js', sourcefile: label, resolveDir: REPO_ROOT },
      bundle: false,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      metafile: true,
      write: false,
      logLevel: 'silent',
    });
    const rawMeta = Object.values(rawRes.metafile?.outputs ?? {})[0];
    for (const imp of rawMeta?.imports ?? []) {
      if (imp.path === 'node:sqlite' && imp.kind !== 'dynamic-import') {
        violations.push(`${imp.kind} "${imp.path}"`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`${label} 严禁包含静态 node:sqlite 导入：${violations.join(', ')}`);
  }
}

/**
 * 静态断言打包产物中仅包含 node:* 外部导入：
 * 基于 esbuild 单次 AST 解析校验静态 import/export、require()、字面量及非字面量动态 import()。
 */
export function assertOnlyNodeBuiltinImports(code, label = 'bundle.mjs') {
  return checkOnlyNodeBuiltinImports(parseBundleImports(code, label), label);
}

/**
 * 静态断言打包产物中严禁出现静态 node:sqlite 导入（防止单文件提升导致 worker_guard/preflight 前崩溃）。
 */
export function assertNoStaticSqliteImport(code, label = 'bundle.mjs') {
  checkNoStaticSqliteImport(parseBundleImports(code, label), label);
}

/**
 * 单次 AST 解析同时执行 node:* 外部导入白名单与禁止静态 node:sqlite 导入校验。
 */
export function assertSafeRuntimeBundleImports(code, label = 'bundle.mjs') {
  const parsed = parseBundleImports(code, label);
  const specifiers = checkOnlyNodeBuiltinImports(parsed, label);
  checkNoStaticSqliteImport(parsed, label);
  return specifiers;
}

function realpathSafe(targetPath) {
  if (typeof fs.realpathSync?.native === 'function') {
    try {
      return fs.realpathSync.native(targetPath);
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') {
        try {
          return fs.realpathSync(targetPath);
        } catch {
          return path.resolve(targetPath);
        }
      }
    }
  }
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function normalizeComparePath(targetPath) {
  const real = realpathSafe(targetPath);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * esbuild 插件：在打包 mcp/sidecar 入口时移除底层 entry.mjs 的顶层自启守卫，避免打包成单文件后触发二次启动。
 */
function createDisableEntrySelfStartPlugin(repoRoot, stats) {
  const mcpEntryAbs = normalizeComparePath(path.join(repoRoot, 'src', 'mcp', 'entry.mjs'));
  const sidecarEntryAbs = normalizeComparePath(path.join(repoRoot, 'src', 'sidecar', 'entry.mjs'));

  return {
    name: 'ovsr-disable-entry-self-start',
    setup(build) {
      build.onLoad({ filter: /entry\.mjs$/ }, (args) => {
        const resolved = normalizeComparePath(args.path);
        if (resolved === mcpEntryAbs) {
          const src = fs.readFileSync(args.path, 'utf8');
          const re = /const isMain\s*=\s*process\.argv\[1\]\s*&&\s*path\.resolve\(process\.argv\[1\]\)\s*===\s*fileURLToPath\(import\.meta\.url\);\r?\nif\s*\(isMain\)\s*\{\r?\n\s*startMcpEntry\(\);\r?\n\}/;
          if (!re.test(src)) {
            throw new Error('无法定位 src/mcp/entry.mjs 的顶层自启守卫，已中止打包以防双重启动。');
          }
          stats.mcp += 1;
          return {
            contents: src.replace(re, '/* bundled: startMcpEntry invoked by runtime wrapper */'),
            loader: 'js',
          };
        }
        if (resolved === sidecarEntryAbs) {
          const src = fs.readFileSync(args.path, 'utf8');
          const re = /if\s*\(isDirectSidecarExecution\(process\.argv\[1\]\)\)\s*\{\r?\n\s*void startSidecarEntry\(\);\r?\n\}/;
          if (!re.test(src)) {
            throw new Error('无法定位 src/sidecar/entry.mjs 的顶层自启守卫，已中止打包以防双重启动。');
          }
          stats.sidecar += 1;
          return {
            contents: src.replace(re, '/* bundled: startSidecarEntry invoked by runtime wrapper */'),
            loader: 'js',
          };
        }
        return null;
      });
    },
  };
}

/**
 * 打包单个 Node ESM 运行入口（仅允许 node:* 外部依赖，零 node_modules 输入）。
 */
export async function buildRuntimeBundle({
  repoRoot = REPO_ROOT,
  entryPath,
  outPath,
  minify = false,
} = {}) {
  const selfStartStats = { mcp: 0, sidecar: 0 };
  const result = await esbuild.build({
    entryPoints: [entryPath],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:*'],
    splitting: false,
    charset: 'utf8',
    minify: Boolean(minify),
    banner: { js: BUNDLE_LICENSE_BANNER },
    metafile: true,
    write: false,
    logLevel: 'silent',
    plugins: [createDisableEntrySelfStartPlugin(repoRoot, selfStartStats)],
  });

  if (result.errors.length > 0 || result.outputFiles.length === 0 || !result.metafile) {
    throw new Error(`esbuild 打包运行时入口失败：${path.basename(entryPath)}`);
  }

  const inputNorms = [];
  for (const inputKey of Object.keys(result.metafile.inputs)) {
    const norm = inputKey.replace(/\\/g, '/');
    inputNorms.push(norm);
    if (norm.includes('node_modules/')) {
      throw new Error(`运行时入口严禁打包 node_modules：${norm}`);
    }
    if (!norm.startsWith('src/') && !norm.startsWith('plugin/runtime/')) {
      throw new Error(`运行时入口包含越界输入模块：${norm}`);
    }
  }

  const entryBase = path.basename(entryPath);
  if (entryBase === 'run-mcp.mjs' || inputNorms.includes('src/mcp/entry.mjs')) {
    if (selfStartStats.mcp !== 1) {
      throw new Error(`src/mcp/entry.mjs 顶层自启守卫剥离次数异常（期望 1，实际 ${selfStartStats.mcp}）。`);
    }
  }
  if (entryBase === 'run-sidecar.mjs' || inputNorms.includes('src/sidecar/entry.mjs')) {
    if (selfStartStats.sidecar !== 1) {
      throw new Error(`src/sidecar/entry.mjs 顶层自启守卫剥离次数异常（期望 1，实际 ${selfStartStats.sidecar}）。`);
    }
  }

  const label = path.basename(outPath);
  const text = result.outputFiles[0].text;
  assertSafeRuntimeBundleImports(text, label);

  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength <= 0 || byteLength >= MAX_RUNTIME_BUNDLE_BYTES) {
    throw new Error(`${label} 产物体积异常：${byteLength} bytes`);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, text, 'utf8');

  return {
    outPath,
    byteLength,
  };
}

/**
 * 打包单文件 MCP App 看板 HTML；发行装配可传入 minify=true 与自定义暂存输出路径。
 */
export async function buildBoard({
  repoRoot = REPO_ROOT,
  outHtmlPath = path.join(repoRoot, 'plugin', 'dist', 'board.html'),
  minify = false,
} = {}) {
  const uiEntry = path.join(repoRoot, 'src', 'ui', 'board.mjs');
  const cssPath = path.join(repoRoot, 'src', 'ui', 'board.css');

  let cssText = fs.readFileSync(cssPath, 'utf8');
  if (minify) {
    const cssRes = await esbuild.transform(cssText, {
      loader: 'css',
      charset: 'utf8',
      minify: true,
      logLevel: 'silent',
    });
    cssText = cssRes.code.trim();
  }
  cssText = cssText.replace(/<\/style/gi, '<\\/style');

  const bundleResult = await esbuild.build({
    entryPoints: [uiEntry],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    charset: 'utf8',
    minify: Boolean(minify),
    banner: { js: BUNDLE_LICENSE_BANNER },
    write: false,
    logLevel: 'silent',
  });

  if (bundleResult.errors.length > 0 || bundleResult.outputFiles.length === 0) {
    throw new Error('esbuild 打包看板脚本失败。');
  }

  const jsText = bundleResult.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  if (/<!--/.test(jsText)) {
    throw new Error('看板内联脚本包含未转义 HTML 注释起始序列 <!--，已拒绝产出。');
  }
  const htmlParts = minify
    ? [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AGY Overseer 监管台</title>',
        `<style>${cssText}</style></head><body><div id="overseer-root"></div><script>${jsText}</script></body></html>`,
      ]
    : [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="utf-8" />',
        '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
        '  <title>AGY Overseer 监管台</title>',
        `  <style>\n${cssText}\n  </style>`,
        '</head>',
        '<body>',
        '  <div id="overseer-root"></div>',
        `  <script>\n${jsText}\n  </script>`,
        '</body>',
        '</html>',
        '',
      ];
  const html = htmlParts.join(minify ? '' : '\n');

  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength >= MAX_BOARD_BYTES) {
    throw new Error(`单文件看板体积 ${byteLength} 字节超出 10 MiB 上限。`);
  }

  fs.mkdirSync(path.dirname(outHtmlPath), { recursive: true });
  fs.writeFileSync(outHtmlPath, html, 'utf8');

  return {
    outHtmlPath,
    byteLength,
  };
}

function collectRelativeFiles(dirPath, prefix = '') {
  const out = [];
  for (const name of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink()) {
      throw new Error(`静态包暂存目录包含符号链接：${rel}`);
    }
    if (lst.isDirectory()) {
      out.push(...collectRelativeFiles(full, rel));
    } else if (lst.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function copyRegularFile(srcPath, dstPath) {
  const lst = fs.lstatSync(srcPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`静态包源文件非法：${srcPath}`);
  }
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.copyFileSync(srcPath, dstPath);
}

/**
 * 组装完整纯静态单层插件目录（严格对齐十一文件清单，先暂存后同卷切换）。
 */
export async function buildStaticBundle({
  repoRoot = REPO_ROOT,
  bundleDir = path.join(repoRoot, 'dist', PLUGIN_NAME),
  minify = false,
  version = OVERSEER_VERSION,
  boardSourcePath = null,
} = {}) {
  const manifestPath = path.join(repoRoot, 'plugin', 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('plugin/plugin.json 顶层必须为对象。');
  }
  if (Object.hasOwn(manifest, 'disabled')) {
    throw new Error('plugin/plugin.json 严禁包含 disabled 字段。');
  }
  if (typeof manifest.description !== 'string' || !manifest.description.startsWith(`v${version} `)) {
    throw new Error(`plugin/plugin.json description 必须保留 "v${version} " 前缀。`);
  }

  const parentDir = path.dirname(bundleDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const token = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const stageDir = path.join(parentDir, `.${path.basename(bundleDir)}.stage-${token}`);
  const backupDir = path.join(parentDir, `.${path.basename(bundleDir)}.bak-${token}`);

  try {
    fs.mkdirSync(stageDir, { recursive: true });

    // 复制固定声明与说明文件
    copyRegularFile(manifestPath, path.join(stageDir, 'plugin.json'));
    copyRegularFile(path.join(repoRoot, 'plugin', 'mcp_config.json'), path.join(stageDir, 'mcp_config.json'));
    copyRegularFile(path.join(repoRoot, 'plugin', 'rules', 'AGENTS.md'), path.join(stageDir, 'rules', 'AGENTS.md'));
    copyRegularFile(
      path.join(repoRoot, 'plugin', 'skills', 'overseer', 'SKILL.md'),
      path.join(stageDir, 'skills', 'overseer', 'SKILL.md'),
    );
    copyRegularFile(
      path.join(repoRoot, 'plugin', 'skills', 'overseer', 'workers-config.md'),
      path.join(stageDir, 'skills', 'overseer', 'workers-config.md'),
    );
    fs.writeFileSync(path.join(stageDir, 'README.md'), buildBundledReadme(version), 'utf8');
    copyRegularFile(path.join(repoRoot, 'LICENSE'), path.join(stageDir, 'LICENSE'));
    copyRegularFile(path.join(repoRoot, 'NOTICE'), path.join(stageDir, 'NOTICE'));

    // 构建或复制单文件看板 dist/board.html
    let boardBytes;
    const stageBoardPath = path.join(stageDir, 'dist', 'board.html');
    if (boardSourcePath) {
      copyRegularFile(boardSourcePath, stageBoardPath);
      boardBytes = fs.statSync(stageBoardPath).size;
    } else {
      const boardRes = await buildBoard({ repoRoot, outHtmlPath: stageBoardPath, minify });
      boardBytes = boardRes.byteLength;
    }

    // esbuild 打包两个自包含 ESM 入口（仅允许 node:* 外部导入）
    const mcpRes = await buildRuntimeBundle({
      repoRoot,
      entryPath: path.join(repoRoot, 'plugin', 'runtime', 'run-mcp.mjs'),
      outPath: path.join(stageDir, 'runtime', 'run-mcp.mjs'),
      minify,
    });
    const sidecarRes = await buildRuntimeBundle({
      repoRoot,
      entryPath: path.join(repoRoot, 'plugin', 'runtime', 'run-sidecar.mjs'),
      outPath: path.join(stageDir, 'runtime', 'run-sidecar.mjs'),
      minify,
    });

    // 精确断言静态包清单与 §2.1 完全一致
    const actualFiles = collectRelativeFiles(stageDir).sort();
    const expectedFiles = [...STATIC_BUNDLE_FILES].sort();
    if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
      throw new Error(
        `静态包文件清单与规范不一致（实际: [${actualFiles.join(', ')}], 期望: [${expectedFiles.join(', ')}]）。`,
      );
    }

    // 同卷改名切换至 bundleDir
    let hadExisting = false;
    try {
      fs.lstatSync(bundleDir);
      hadExisting = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (hadExisting) {
      fs.renameSync(bundleDir, backupDir);
    }
    try {
      fs.renameSync(stageDir, bundleDir);
    } catch (err) {
      if (hadExisting && fs.existsSync(backupDir)) {
        try { fs.renameSync(backupDir, bundleDir); } catch {}
      }
      throw err;
    }
    if (hadExisting && fs.existsSync(backupDir)) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    }

    return {
      bundleDir,
      boardBytes,
      mcpBundlePath: path.join(bundleDir, 'runtime', 'run-mcp.mjs'),
      mcpBytes: mcpRes.byteLength,
      sidecarBundlePath: path.join(bundleDir, 'runtime', 'run-sidecar.mjs'),
      sidecarBytes: sidecarRes.byteLength,
    };
  } finally {
    if (fs.existsSync(stageDir)) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    }
  }
}

/**
 * 构建看板与统一静态单层目录 dist/agy-overseer/（先执行版本一致性 fail-fast 校验）。
 */
export async function buildAll({
  repoRoot = REPO_ROOT,
  bundleDir = path.join(repoRoot, 'dist', PLUGIN_NAME),
  boardOutPath = path.join(repoRoot, 'plugin', 'dist', 'board.html'),
  minify = false,
} = {}) {
  const versionCheck = checkVersionSync(repoRoot);
  if (!versionCheck.ok) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      `版本一致性校验失败，已中止构建：\n- ${versionCheck.errors.join('\n- ')}`,
    );
  }
  const { outHtmlPath, byteLength } = await buildBoard({ repoRoot, outHtmlPath: boardOutPath, minify });
  const bundle = await buildStaticBundle({
    repoRoot,
    bundleDir,
    minify,
    version: versionCheck.version,
    boardSourcePath: outHtmlPath,
  });

  return {
    boardPath: outHtmlPath,
    bytes: byteLength,
    bundleDir: bundle.bundleDir,
    mcpBundlePath: bundle.mcpBundlePath,
    mcpBytes: bundle.mcpBytes,
    sidecarBundlePath: bundle.sidecarBundlePath,
    sidecarBytes: bundle.sidecarBytes,
  };
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = fileURLToPath(import.meta.url);
const isMain =
  entryPath.length > 0 &&
  (process.platform === 'win32'
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath);
if (isMain) {
  const res = await buildAll();
  process.stdout.write(
    `[build.mjs] 构建完成：board=${res.boardPath} (${res.bytes} bytes), bundle=${res.bundleDir}, run-mcp=${res.mcpBytes} bytes, run-sidecar=${res.sidecarBytes} bytes\n`,
  );
}
