// scripts/bundle-manifest.ts — 11 文件纯静态单层插件包唯一白名单真相源

/** 完整发行静态包精确 11 文件白名单（与开发态 dist/<pluginName>/ 及发布 ZIP 顶层同构）。 */
export const RELEASE_BUNDLE_FILES = Object.freeze([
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
] as const);

export type ReleaseBundleFile = (typeof RELEASE_BUNDLE_FILES)[number];

/** 运行态与 doctor 必检前 8 项静态必需文件。 */
export const STATIC_RUNTIME_REQUIRED_FILES = Object.freeze(
  RELEASE_BUNDLE_FILES.slice(0, 8),
) as readonly ReleaseBundleFile[];

/** 静态包严禁出现的 7 项禁用目录/路径。 */
export const FORBIDDEN_BUNDLE_PATHS = Object.freeze([
  'sidecars',
  'src',
  'node_modules',
  'runtime/repo-root.json',
  'runtime/setup.mjs',
  'runtime/wait-run.mjs',
  'runtime/release-manifest.json',
] as const);

/** plugin.json 顶层唯一允许的 8 个规范键（严禁 disabled 或其它未知键）。 */
export const PLUGIN_JSON_ALLOWED_KEYS = Object.freeze([
  'name',
  'displayName',
  'description',
  'version',
  'author',
  'homepage',
  'repository',
  'suggestedPrompts',
] as const);
