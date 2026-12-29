// packages/protocol/src/workspace-selector.ts — 跨仓路径选择器与 config.workspace 优先级纯协议模块（零 node:*、零 DOM）

/** Case/通用入口允许的工作区路径选择器键（按规范优先级排序）。 */
export const WORKSPACE_PATH_SELECTOR_KEYS = Object.freeze([
  'projectPath',
  'cwd',
  'workspacePath',
  'targetPath',
] as const);

export type WorkspacePathSelectorKey = (typeof WORKSPACE_PATH_SELECTOR_KEYS)[number];

/** 单发 dispatch 封闭允许的路径选择器键（严禁扩展为 Case 4 键）。 */
export const DISPATCH_WORKSPACE_PATH_SELECTOR_KEYS = Object.freeze([
  'projectPath',
  'cwd',
] as const);

export type DispatchWorkspacePathSelectorKey =
  (typeof DISPATCH_WORKSPACE_PATH_SELECTOR_KEYS)[number];

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 读取原始生效的 workspace 入参（保留非对象/空串等非法值存在性，供权威边界 Fail-Closed 校验）：
 * 当存在 config.workspace（且非 undefined）时优先于顶层 workspace。
 */
export function readRawWorkspaceOption(input: Readonly<Record<string, unknown>>): unknown {
  const cfg = isPlainRecord(input['config']) ? input['config'] : undefined;
  return cfg && Object.prototype.hasOwnProperty.call(cfg, 'workspace') && cfg['workspace'] !== undefined
    ? cfg['workspace']
    : input['workspace'];
}

/**
 * 解析生效的 workspace 配置对象（与 compileCasePlan#readConfigOrTop 严格一致）：
 * 当存在 config.workspace（且非 undefined）时优先于顶层 workspace。
 */
export function resolveEffectiveWorkspaceOption(
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | null {
  const rawWs = readRawWorkspaceOption(input);
  return isPlainRecord(rawWs) ? rawWs : null;
}

/** 判断输入是否指定了 workspace.mode === 'reuse'（兼容 config.workspace 优先）。 */
export function isReuseWorkspaceMode(input: Readonly<Record<string, unknown>>): boolean {
  const ws = resolveEffectiveWorkspaceOption(input);
  return ws?.['mode'] === 'reuse';
}

/** 提取生效 reuse 模式的非空 workspaceId（兼容 config.workspace 优先）。 */
export function extractReuseWorkspaceId(
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  const ws = resolveEffectiveWorkspaceOption(input);
  if (ws?.['mode'] !== 'reuse') return undefined;
  return readNonEmptyString(ws['workspaceId']);
}

export interface ExtractedWorkspaceSelectors {
  readonly explicitPath?: string;
  readonly explicitPathKey?: string;
  readonly explicitProjectId?: string;
  readonly hasAnyPath: boolean;
}

/**
 * 按规范顺序提取显式工作区选择器（projectPath -> cwd -> workspacePath -> targetPath 及 projectId）。
 */
export function extractWorkspaceSelectors(
  input: Readonly<Record<string, unknown>>,
  pathKeys: readonly string[] = WORKSPACE_PATH_SELECTOR_KEYS,
): ExtractedWorkspaceSelectors {
  let explicitPath: string | undefined;
  let explicitPathKey: string | undefined;
  let hasAnyPath = false;
  for (const key of pathKeys) {
    const val = readNonEmptyString(input[key]);
    if (val !== undefined) {
      hasAnyPath = true;
      if (explicitPath === undefined) {
        explicitPath = val;
        explicitPathKey = key;
      }
    }
  }
  const explicitProjectId = readNonEmptyString(input['projectId']);
  return {
    ...(explicitPath !== undefined ? { explicitPath, explicitPathKey } : {}),
    ...(explicitProjectId !== undefined ? { explicitProjectId } : {}),
    hasAnyPath,
  };
}

/**
 * 判断入参是否已显式指定工作区选择器或合法 reuse 工作区（供 MCP roots/list 跳过判定与 Sidecar 路由共享）。
 */
export function hasExplicitWorkspaceSelectorOrReuse(
  input: Readonly<Record<string, unknown>>,
): boolean {
  if (extractReuseWorkspaceId(input) !== undefined) return true;
  const selectors = extractWorkspaceSelectors(input);
  return selectors.explicitPath !== undefined || selectors.explicitProjectId !== undefined;
}
