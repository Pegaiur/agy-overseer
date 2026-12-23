// src/ctl/bundle-manifest.mjs — 统一 11 文件单层静态包清单单一真相源（零导入、严禁被 runtime 入口打包）。

// 统一 11 文件单层静态包清单（开发安装 dist/agy-overseer/ 与发行 ZIP agy-overseer/ 完全同构）
export const STATIC_BUNDLE_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/overseer/SKILL.md',
  'skills/overseer/workers-config.md',
  'dist/board.html',
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
  'README.md',
  'LICENSE',
  'NOTICE',
]);

// 运行期必需静态文件子集（用于安装核验与 doctor 诊断，避免强依赖说明文档文件）
export const STATIC_RUNTIME_REQUIRED_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/overseer/SKILL.md',
  'skills/overseer/workers-config.md',
  'dist/board.html',
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
]);

// 静态包严禁出现的遗留或开发态路径（独立于 errors.mjs，防止被 esbuild 打包进 runtime/run-*.mjs）
export const FORBIDDEN_BUNDLE_PATHS = Object.freeze([
  'sidecars',
  'src',
  'node_modules',
  'runtime/repo-root.json',
  'runtime/setup.mjs',
  'runtime/wait-run.mjs',
  'runtime/release-manifest.json',
]);
