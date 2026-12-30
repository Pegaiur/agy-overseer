// scripts/bundle-manifest.ts — 13 文件纯静态单层插件包与发行元数据唯一真相源

/** skills/overseer/ 下与 SKILL.md 同级的专题参考手册（最大跳深 1）。 */
export const SKILL_REFERENCE_FILES = Object.freeze([
  'skills/overseer/workers-config.md',
  'skills/overseer/multi-window.md',
  'skills/overseer/ops-and-params.md',
] as const);

/** 随包全部 Skill 文档（主入口 + 同级专题参考，供构建与守卫单源复用）。 */
export const SKILL_BUNDLE_FILES = Object.freeze([
  'skills/overseer/SKILL.md',
  ...SKILL_REFERENCE_FILES,
] as const);

/** 完整发行静态包精确 13 文件白名单（与开发态 dist/<pluginName>/ 及发布 ZIP 顶层同构）。 */
export const RELEASE_BUNDLE_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  ...SKILL_BUNDLE_FILES,
  'dist/board.html',
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
  'README.md',
  'LICENSE',
  'NOTICE',
] as const);

export type ReleaseBundleFile = (typeof RELEASE_BUNDLE_FILES)[number];

/** 运行态与 doctor 显式必检的原 8 项静态必需文件（严禁用数组切片派生，防新增专题文档挤出运行入口）。 */
export const STATIC_RUNTIME_REQUIRED_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/overseer/SKILL.md',
  'skills/overseer/workers-config.md',
  'dist/board.html',
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
] as const satisfies readonly ReleaseBundleFile[]);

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

/** 发行归档严禁出现的目录段（按路径段不区分大小写匹配）。 */
export const FORBIDDEN_ARCHIVE_DIR_SEGMENTS = Object.freeze([
  'node_modules',
  'sidecars',
  'src',
] as const);

/** 发行归档严禁出现的文件基名（按不区分大小写匹配）。 */
export const FORBIDDEN_ARCHIVE_BASENAMES = Object.freeze([
  'repo-root.json',
  'release-manifest.json',
  'setup.mjs',
  'deploy.mjs',
  'wait-run.mjs',
] as const);

/** 随包 README.md 严禁残留的开发期令牌。 */
export const FORBIDDEN_README_TOKENS = Object.freeze([
  'reload-dev',
  'scripts/live',
  'dev-temp/',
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

/** 发行插件包规范元数据（供 scripts/build.ts 生成与 scripts/release.ts 校验单源复用）。 */
export const PLUGIN_METADATA = Object.freeze({
  author: 'Pegaiur',
  repository: 'https://github.com/Pegaiur/agy-overseer',
  homepage: 'https://github.com/Pegaiur/agy-overseer#readme',
} as const);

/** mcp_config.json 规范服务器启动配置（供构建与归档验包单源复用）。 */
export const MCP_SERVER_CONFIG_SPEC = Object.freeze({
  command: 'node',
  args: Object.freeze([
    '${PLUGIN_ROOT}/runtime/run-mcp.mjs',
    '--plugin-root=${PLUGIN_ROOT}',
    '--plugin-data=${PLUGIN_DATA}',
  ] as const),
  timeoutSeconds: 660,
  backgroundTools: Object.freeze(['overseer_submit_wait', 'overseer_wait'] as const),
} as const);
