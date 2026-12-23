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

你正在查看已安装的 **AGY Overseer（OVSR）** 插件。启用后即可在 **Antigravity Desktop** 对话中直接指挥 Antigravity、OpenAI Codex 与 Hermes Agent 协同工作。

## 快速开始

1. **启用插件**：打开 Antigravity Desktop → **Installed** 页面，确认 **AGY Overseer** 版本为 \`${tag}\` 并启用。
2. **只读自检**：在对话中输入：*“打开 Overseer 看板，列出当前工作区和可用 Worker 状态，不要派发任务。”*
3. **开始协作**：直接用自然语言说明需求，例如：
   - *“用 OVSR 实现这个修复，并安排独立盲审复核通过后再收尾。”*
   - *“用 OVSR 让两个不同模型在互不可见的情况下，分别评估这两种迁移方案的优劣。”*
   - *“用 OVSR 只读深挖一下这个模块的报错根因，汇总结论和待确认项。”*

## 运行环境与数据位置

- **运行环境**：Windows + Antigravity Desktop + **Node.js >= 22.13.0**（无需另装 npm 依赖）。
- **数据目录**：\`%USERPROFILE%\\.gemini\\antigravity\\plugin_data\\agy-overseer\`（保存任务记录、产物与自定义 \`workers.json\`）。
- **临时工作树目录**：\`%TEMP%\\agy-overseer-worktrees\`（与数据目录物理分离，**不包含**在数据目录备份内；有价值的工作现场请单独留存）。

## 常见问题排查

| 现象 | 排查方式 |
|---|---|
| 找不到 OVSR 工具 | 确认在 Antigravity Desktop 主会话中使用，且插件已在 Installed 页面启用（Worker 子代理内部禁止递归调用）。 |
| 看板提示后台离线或启动较慢 | 后台服务按需自动拉起、空闲自动退出，首次发起调用时会自动启动；若持续失败，请执行 \`node -v\` 确认版本不低于 \`22.13.0\` 并重启 Desktop。 |
| 派发提示忙碌（\`BUSY\`） | 同一工作区已有活跃写任务时会自动防冲突拦截；等待其完成，或经你明确确认后新建 \`worktree\` 隔离执行。 |
| Codex / Hermes 显示不可用 | 未装 Codex 时可纯 AGY 运行；安装 \`hermes\` CLI 后需在 \`workers.json\` 添加预设或改绑槽位方可使用，缺 CLI 时会诚实提示不可用。 |
| 看板无法一键跳转 Codex 会话 | 普通单任务与非盲会诊默认使用临时会话，不会落入 Codex 列表；仅持久会话支持一键跳转与续聊。 |
| 出现 \`unknown\` 遗留占用 | 进程停稳状态尚未核实时会保留占位防误写；确认目标进程已退出后，通过显式 \`release\` 清除占位。 |

## 自定义 Worker 与优先级

- 编辑数据目录下的 \`workers.json\`（\`schemaVersion: 2\`）可新增 Hermes 预设、调整内置槽位模型/驱动，或配置 \`driverPriority\`（仅影响目录展示与备选推荐顺序，绝不暗中降档或切换驱动），保存即热生效，**无需重启应用**。
- 详细示例、字段说明与告警排障见随包手册：[workers-config.md](./skills/overseer/workers-config.md)。

## 升级与卸载

- **升级**：先收尾运行中任务并停用插件，保留数据目录（按需备份时请另行处理临时工作树），删除旧插件目录后解压新版覆盖；完整步骤见同版 [INSTALL.md](${repo}/blob/${tag}/INSTALL.md)。
- **卸载**：先收尾并停用插件，再移除插件目录；用户数据目录与临时工作树默认保留。

## 公开文档与许可

- 同版安装与升级说明：[INSTALL.md](${repo}/blob/${tag}/INSTALL.md)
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
