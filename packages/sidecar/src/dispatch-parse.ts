// packages/sidecar/src/dispatch-parse.ts — Sidecar /v1/call 单发派发入参严格解析与归一化（禁静默丢弃非法类型）

import {
  ContractError,
  ERROR_CODES,
  normalizeSingleDispatch,
  type EphemeralTriState,
  type NormalizedSingleDispatch,
  type PeerToolApprovalRule,
  type RunAccess,
  type WorkspaceDispatchOption,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import type { AttachExistingWorktreeInput } from '@ovsr/drivers';

export interface ExpectedLockedCheckout {
  readonly checkoutRoot: string;
  readonly checkoutKey: string;
  readonly sourceCheckoutRoot?: string;
}

export interface LaunchRunRequest {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly role: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly brief: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly cwd: string;
  readonly cwdRel: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: AttachExistingWorktreeInput;
  readonly expectedLockedCheckout?: ExpectedLockedCheckout;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly resumeMessage?: string;
  readonly isMultiMember?: boolean;
  readonly inlinePeerActive?: boolean;
  readonly allowedAskTargets?: readonly string[];
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
  readonly injectSavepointError?: () => void;
}

export interface StartSingleCaseLaunchMeta {
  readonly ephemeralTriState: EphemeralTriState;
  readonly cwd: string;
  readonly cwdRel: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: AttachExistingWorktreeInput;
  readonly expectedLockedCheckout?: ExpectedLockedCheckout;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly resumeMessage?: string;
  readonly isMultiMember?: boolean;
  readonly inlinePeerActive?: boolean;
  readonly allowedAskTargets?: readonly string[];
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
  readonly injectSavepointError?: () => void;
}

function readStrictOptStr(
  obj: Record<string, unknown>,
  key: string,
  options: { readonly allowEmpty?: boolean } = {},
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (typeof obj[key] !== 'string') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为字符串。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  const trimmed = obj[key].trim();
  if (trimmed.length === 0) {
    if (options.allowEmpty) return undefined;
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为非空字符串。`, {
      reason: 'invalid_field_value',
      details: { field: key },
    });
  }
  return trimmed;
}

function readStrictOptNum(obj: Record<string, unknown>, key: string): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key])) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为有限数字。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  return obj[key];
}

function readStrictOptBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (typeof obj[key] !== 'boolean') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为布尔值。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  return obj[key];
}

function readStrictOptStringArray(
  obj: Record<string, unknown>,
  key: string,
): readonly string[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (!Array.isArray(obj[key])) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为字符串数组。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  const out: string[] = [];
  for (const item of obj[key] as unknown[]) {
    if (typeof item !== 'string') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 的每项必须为字符串。`, {
        reason: 'invalid_field_type',
        details: { field: key },
      });
    }
    out.push(item);
  }
  return out;
}

const ALLOWED_WORKSPACE_OPT_KEYS = new Set(['mode', 'workspaceId', 'scope']);

function parseWorkspaceOption(value: unknown): WorkspaceDispatchOption | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 workspace 必须为 JSON 对象。', {
      reason: 'invalid_workspace_option',
    });
  }
  const obj = value as Record<string, unknown>;
  const unknownKeys = Object.keys(obj).filter((k) => !ALLOWED_WORKSPACE_OPT_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 workspace 包含未授权键：${unknownKeys.join(', ')}`,
      { reason: 'invalid_workspace_option', details: { unknownKeys } },
    );
  }
  const mode = readStrictOptStr(obj, 'mode');
  if (mode !== 'direct' && mode !== 'worktree' && mode !== 'reuse') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 workspace.mode：${String(obj['mode'])}`,
      { reason: 'invalid_workspace_mode' },
    );
  }
  const wsId = readStrictOptStr(obj, 'workspaceId');
  const wsScope = readStrictOptStringArray(obj, 'scope');
  return {
    mode,
    ...(wsId ? { workspaceId: wsId } : {}),
    ...(wsScope !== undefined ? { scope: wsScope } : {}),
  };
}

/** 解析并归一化单发 dispatch 入参（直连 IPC 同样严格类型校验，严禁静默丢弃非法字段）。 */
export function parseSingleDispatchPlan(
  input: Record<string, unknown>,
  actor?: Readonly<Record<string, unknown>>,
): {
  readonly plan: NormalizedSingleDispatch;
  readonly inputPayload: Record<string, unknown>;
  readonly commonLaunchMeta: Omit<
    StartSingleCaseLaunchMeta,
    'cwd' | 'cwdRel' | 'worktree' | 'reuseWorktree'
  >;
} {
  const workspaceOpt = parseWorkspaceOption(input['workspace']);
  const actorObj = actor ? (actor as Record<string, unknown>) : {};
  const plan = normalizeSingleDispatch({
    brief: typeof input['brief'] === 'string' ? input['brief'] : '',
    adapter: readStrictOptStr(input, 'adapter'),
    workerId: readStrictOptStr(input, 'workerId'),
    purpose: readStrictOptStr(input, 'purpose'),
    title: readStrictOptStr(input, 'title', { allowEmpty: true }),
    maxRuns: readStrictOptNum(input, 'maxRuns'),
    ephemeral: readStrictOptBool(input, 'ephemeral'),
    entryPaths: readStrictOptStringArray(input, 'entryPaths'),
    imagePaths: readStrictOptStringArray(input, 'imagePaths'),
    scope: readStrictOptStringArray(input, 'scope'),
    sourceRunId: readStrictOptStr(input, 'sourceRunId'),
    sourceMode: readStrictOptStr(input, 'sourceMode') as 'default' | 'changes' | undefined,
    isolation: readStrictOptStr(input, 'isolation') as 'direct' | 'worktree' | undefined,
    workspace: workspaceOpt,
    resumeSessionId: readStrictOptStr(input, 'resumeSessionId'),
    sessionId: readStrictOptStr(input, 'sessionId'),
    keepSessionDir: readStrictOptBool(input, 'keepSessionDir'),
    model: readStrictOptStr(input, 'model'),
    thoughtLevel: readStrictOptStr(input, 'thoughtLevel'),
    mode: readStrictOptStr(input, 'mode'),
    sessionKey: readStrictOptStr(input, 'sessionKey', { allowEmpty: true }),
    memoryKey: readStrictOptStr(input, 'memoryKey', { allowEmpty: true }),
    actorSubject:
      readStrictOptStr(input, 'actorSubject', { allowEmpty: true }) ??
      readStrictOptStr(actorObj, 'subject', { allowEmpty: true }),
    conversationId:
      readStrictOptStr(input, 'conversationId', { allowEmpty: true }) ??
      readStrictOptStr(actorObj, 'conversationId', { allowEmpty: true }),
  });

  const inputPayload: Record<string, unknown> = {
    brief: plan.brief,
    ephemeralTriState: plan.ephemeralTriState,
    ...(plan.entryPaths ? { entryPaths: [...plan.entryPaths] } : {}),
    ...(plan.imagePaths ? { imagePaths: [...plan.imagePaths] } : {}),
    ...(plan.scope ? { scope: [...plan.scope] } : {}),
    ...(plan.sourceRunId ? { sourceRunId: plan.sourceRunId } : {}),
    ...(plan.sourceMode ? { sourceMode: plan.sourceMode } : {}),
    workspaceMode: plan.workspaceMode,
    ...(plan.workspaceId ? { workspaceId: plan.workspaceId } : {}),
    ...(plan.resumeSessionId ? { resumeSessionId: plan.resumeSessionId } : {}),
    ...(plan.sessionId ? { sessionId: plan.sessionId } : {}),
    ...(plan.keepSessionDir !== undefined ? { keepSessionDir: plan.keepSessionDir } : {}),
    ...(plan.model ? { model: plan.model } : {}),
    ...(plan.thoughtLevel ? { thoughtLevel: plan.thoughtLevel } : {}),
    ...(plan.mode ? { mode: plan.mode } : {}),
  };

  const commonLaunchMeta = {
    ephemeralTriState: plan.ephemeralTriState,
    entryPaths: plan.entryPaths,
    imagePaths: plan.imagePaths,
    scope: plan.scope,
    sourceRunId: plan.sourceRunId,
    sourceMode: plan.sourceMode,
    resumeSessionId: plan.resumeSessionId,
    sessionId: plan.sessionId,
    keepSessionDir: plan.keepSessionDir,
    model: plan.model,
    thoughtLevel: plan.thoughtLevel,
    mode: plan.mode,
  };

  return { plan, inputPayload, commonLaunchMeta };
}
