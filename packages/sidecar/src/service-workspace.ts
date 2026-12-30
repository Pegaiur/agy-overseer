// packages/sidecar/src/service-workspace.ts — Sidecar 工作区路径选择器校验与坐标解析辅助（独立叶模块）

import {
  ContractError,
  ERROR_CODES,
  WORKSPACE_PATH_SELECTOR_KEYS,
  extractReuseWorkspaceId,
} from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri, realpathSafe } from '@ovsr/platform';
import type { StoreHandle } from '@ovsr/store';

function asOptStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readStrictOptionalSelector(
  input: Record<string, unknown>,
  key: string,
): { readonly provided: boolean; readonly value?: string } {
  if (!Object.prototype.hasOwnProperty.call(input, key) || input[key] === undefined) {
    return { provided: false };
  }
  if (typeof input[key] !== 'string' || input[key].trim().length === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${key} 必须为非空字符串。`,
      { reason: 'invalid_workspace_selector', details: { field: key } },
    );
  }
  return { provided: true, value: input[key].trim() };
}

export function validateWorkspaceSelectors(input: Record<string, unknown>): {
  readonly explicitPath?: string;
  readonly explicitProjectId?: string;
} {
  let explicitPath: string | undefined;
  let anyPathProvided = false;
  for (const key of WORKSPACE_PATH_SELECTOR_KEYS) {
    const parsed = readStrictOptionalSelector(input, key);
    if (parsed.provided) {
      anyPathProvided = true;
      if (explicitPath === undefined) {
        explicitPath = parsed.value;
      }
    }
  }
  const projectIdParsed = readStrictOptionalSelector(input, 'projectId');
  if (anyPathProvided && projectIdParsed.provided) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectPath（或 cwd/workspacePath/targetPath）与 projectId 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  return { explicitPath, explicitProjectId: projectIdParsed.value };
}

export function resolveSidecarWorkspacePath(
  store: StoreHandle,
  input: Record<string, unknown>,
  sessionRoot?: string,
): { readonly cwd: string; readonly explicitProjectId?: string } {
  const { explicitPath, explicitProjectId } = validateWorkspaceSelectors(input);
  if (explicitPath) {
    return { cwd: realpathSafe(assertAbsoluteLocalPathOrFileUri(explicitPath, 'projectPath')) };
  }
  if (explicitProjectId) {
    const projects = store.listProjects();
    const matched = projects.find((p) => p.projectId === explicitProjectId);
    if (!matched) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `找不到已登记的 projectId：${explicitProjectId}`,
        { reason: 'project_not_found', details: { projectId: explicitProjectId } },
      );
    }
    return { cwd: realpathSafe(matched.projectRoot), explicitProjectId };
  }
  const trimmedSessionRoot = asOptStr(sessionRoot);
  if (trimmedSessionRoot) {
    return { cwd: realpathSafe(trimmedSessionRoot) };
  }
  throw new ContractError(
    ERROR_CODES.WORKSPACE_REQUIRED,
    '必须提供 projectPath / projectId 或唯一会话工作区根路径。',
    { reason: 'workspace_required' },
  );
}

export function resolveCaseWorkspaceCoords(
  store: StoreHandle,
  input: Record<string, unknown>,
  sessionRoot?: string,
): {
  readonly cwd: string;
  readonly explicitProjectId?: string;
  readonly hasCallerPath: boolean;
  readonly hasExplicitPath: boolean;
} {
  const selectors = validateWorkspaceSelectors(input);
  const reuseWsId = extractReuseWorkspaceId(input);
  const hasExplicitPath = Boolean(selectors.explicitPath || asOptStr(sessionRoot));
  if (selectors.explicitPath || selectors.explicitProjectId || asOptStr(sessionRoot)) {
    const resolved = resolveSidecarWorkspacePath(store, input, sessionRoot);
    return {
      cwd: resolved.cwd,
      explicitProjectId: resolved.explicitProjectId,
      hasCallerPath: true,
      hasExplicitPath,
    };
  }
  if (reuseWsId !== undefined) {
    const existingWs = store.queryWorkspace(reuseWsId);
    if (!existingWs) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到待重挂的工作区：${reuseWsId}`, {
        reason: 'workspace_not_found',
      });
    }
    return { cwd: realpathSafe(existingWs.checkoutRoot), hasCallerPath: false, hasExplicitPath };
  }
  const resolved = resolveSidecarWorkspacePath(store, input, sessionRoot);
  return {
    cwd: resolved.cwd,
    explicitProjectId: resolved.explicitProjectId,
    hasCallerPath: false,
    hasExplicitPath,
  };
}
