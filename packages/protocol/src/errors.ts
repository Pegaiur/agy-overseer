// packages/protocol/src/errors.ts — 跨边界稳定错误码、ContractError 与封闭 14 字段 MCP 错误分支

/** 核心公开 11 错误码（对外协议契约稳定集）。 */
export const PUBLIC_ERROR_CODES = Object.freeze({
  WORKSPACE_REQUIRED: 'WORKSPACE_REQUIRED',
  WORKSPACE_AMBIGUOUS: 'WORKSPACE_AMBIGUOUS',
  NOT_FOUND: 'NOT_FOUND',
  REQUEST_CONFLICT: 'REQUEST_CONFLICT',
  STALE_CONTROL: 'STALE_CONTROL',
  BUSY: 'BUSY',
  SIDECAR_OFFLINE: 'SIDECAR_OFFLINE',
  UNSUPPORTED: 'UNSUPPORTED',
  TOO_LARGE: 'TOO_LARGE',
  INVALID_INPUT: 'INVALID_INPUT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const);

export type PublicErrorCode = (typeof PUBLIC_ERROR_CODES)[keyof typeof PUBLIC_ERROR_CODES];

/** 全仓统一错误码（包含核心 11 公开码与内部 IPC/通道/编排诊断码）。 */
export const ERROR_CODES = Object.freeze({
  ...PUBLIC_ERROR_CODES,
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  SIDECAR_UNAVAILABLE: 'SIDECAR_UNAVAILABLE',
  SIDECAR_PROTOCOL: 'SIDECAR_PROTOCOL',
  INSTANCE_MISMATCH: 'INSTANCE_MISMATCH',
  WRITE_UNCERTAIN: 'WRITE_UNCERTAIN',
  RECURSION_BLOCKED: 'RECURSION_BLOCKED',
  DRIVER_UNAVAILABLE: 'DRIVER_UNAVAILABLE',
  DEADLINE_EXCEEDED: 'DEADLINE_EXCEEDED',
  CANCELLED: 'CANCELLED',
} as const);

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** 将内部/传输错误码清晰映射至公开 11 错误码契约。 */
export function mapToPublicErrorCode(code: ErrorCode): PublicErrorCode {
  switch (code) {
    case ERROR_CODES.WORKSPACE_REQUIRED:
    case ERROR_CODES.WORKSPACE_AMBIGUOUS:
    case ERROR_CODES.NOT_FOUND:
    case ERROR_CODES.REQUEST_CONFLICT:
    case ERROR_CODES.STALE_CONTROL:
    case ERROR_CODES.BUSY:
    case ERROR_CODES.SIDECAR_OFFLINE:
    case ERROR_CODES.UNSUPPORTED:
    case ERROR_CODES.TOO_LARGE:
    case ERROR_CODES.INVALID_INPUT:
    case ERROR_CODES.INTERNAL_ERROR:
      return code;
    case ERROR_CODES.INVALID_ARGUMENT:
      return PUBLIC_ERROR_CODES.INVALID_INPUT;
    case ERROR_CODES.SIDECAR_UNAVAILABLE:
    case ERROR_CODES.SIDECAR_PROTOCOL:
      return PUBLIC_ERROR_CODES.SIDECAR_OFFLINE;
    case ERROR_CODES.INSTANCE_MISMATCH:
    case ERROR_CODES.CANCELLED:
      return PUBLIC_ERROR_CODES.STALE_CONTROL;
    case ERROR_CODES.RECURSION_BLOCKED:
    case ERROR_CODES.DRIVER_UNAVAILABLE:
      return PUBLIC_ERROR_CODES.UNSUPPORTED;
    case ERROR_CODES.WRITE_UNCERTAIN:
    case ERROR_CODES.DEADLINE_EXCEEDED:
      return PUBLIC_ERROR_CODES.INTERNAL_ERROR;
  }
}

export const SUGGESTED_ACTIONS = Object.freeze([
  'wait',
  'query_request',
  'query_status',
  'query_detail',
  'stop',
  'release',
  'step',
  'step:retry',
  'step:rework',
  'step:review',
  'step:publish',
  'close',
  'retry',
  'provide_workspace',
  'select_workspace',
  'reduce_input',
  'check_sidecar',
] as const);

export type SuggestedAction = (typeof SUGGESTED_ACTIONS)[number];

const SUGGESTED_ACTION_SET: ReadonlySet<string> = new Set(SUGGESTED_ACTIONS);

const LEGACY_RESUME_ACTION_MAP: Readonly<Record<string, SuggestedAction>> = Object.freeze({
  resume: 'step',
  'resume:retry': 'step:retry',
  'resume:rework': 'step:rework',
  'resume:review': 'step:review',
  'resume:publish': 'step:publish',
});

/** 去重并截断至最多 3 个合法 suggestedActions 枚举（兼容将历史 resume/* 自动映射为 step/*）。 */
export function normalizeSuggestedActions(
  actions: readonly string[] | undefined,
): readonly SuggestedAction[] {
  if (!actions || actions.length === 0) return [];
  const result: SuggestedAction[] = [];
  const seen = new Set<string>();
  for (const item of actions) {
    if (result.length >= 3) break;
    if (typeof item !== 'string') continue;
    const mapped = LEGACY_RESUME_ACTION_MAP[item] ?? item;
    if (!SUGGESTED_ACTION_SET.has(mapped) || seen.has(mapped)) {
      continue;
    }
    seen.add(mapped);
    result.push(mapped as SuggestedAction);
  }
  return result;
}

/** 封闭 14 字段 MCP 错误分支（必填 3 字段 + 可选 11 字段，严禁附带越界键）。 */
export interface McpErrorResultBranch {
  readonly code: PublicErrorCode;
  readonly message: string;
  readonly next: string;
  readonly requestId?: string;
  readonly reason?: string;
  readonly projectId?: string;
  readonly checkoutRoot?: string;
  readonly accepted?: boolean;
  readonly candidates?: readonly string[];
  readonly conflictingRunIds?: readonly string[];
  readonly conflictingCaseIds?: readonly string[];
  readonly alternatives?: readonly string[];
  readonly suggestedActions?: readonly SuggestedAction[];
  readonly unresolvedRunIds?: readonly string[];
}

export interface BuildMcpErrorBranchInput {
  readonly code: ErrorCode;
  readonly message: string;
  readonly next: string;
  readonly requestId?: string;
  readonly reason?: string;
  readonly projectId?: string;
  readonly checkoutRoot?: string;
  readonly accepted?: boolean;
  readonly candidates?: readonly string[];
  readonly conflictingRunIds?: readonly string[];
  readonly conflictingCaseIds?: readonly string[];
  readonly alternatives?: readonly string[];
  readonly suggestedActions?: readonly string[];
  readonly unresolvedRunIds?: readonly string[];
}

function dedupeNonEmptyStrings(items: readonly string[] | undefined): readonly string[] | undefined {
  if (!items || items.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

/** 构造封闭 14 字段 MCP 错误分支对象：自动映射公开错误码、去重截断 suggestedActions (<=3)、剥离一切未知键。 */
export function buildMcpErrorResultBranch(input: BuildMcpErrorBranchInput): McpErrorResultBranch {
  const code = mapToPublicErrorCode(input.code);
  const branch: {
    code: PublicErrorCode;
    message: string;
    next: string;
    requestId?: string;
    reason?: string;
    projectId?: string;
    checkoutRoot?: string;
    accepted?: boolean;
    candidates?: readonly string[];
    conflictingRunIds?: readonly string[];
    conflictingCaseIds?: readonly string[];
    alternatives?: readonly string[];
    suggestedActions?: readonly SuggestedAction[];
    unresolvedRunIds?: readonly string[];
  } = {
    code,
    message: input.message,
    next: input.next,
  };

  if (typeof input.requestId === 'string' && input.requestId.length > 0) {
    branch.requestId = input.requestId;
  }
  if (typeof input.reason === 'string' && input.reason.length > 0) {
    branch.reason = input.reason;
  }
  if (typeof input.projectId === 'string' && input.projectId.length > 0) {
    branch.projectId = input.projectId;
  }
  if (typeof input.checkoutRoot === 'string' && input.checkoutRoot.length > 0) {
    branch.checkoutRoot = input.checkoutRoot;
  }
  if (typeof input.accepted === 'boolean') {
    branch.accepted = input.accepted;
  }
  const candidates = dedupeNonEmptyStrings(input.candidates);
  if (candidates) {
    branch.candidates = candidates;
  }
  const conflictingRunIds = dedupeNonEmptyStrings(input.conflictingRunIds);
  if (conflictingRunIds) {
    branch.conflictingRunIds = conflictingRunIds;
  }
  const conflictingCaseIds = dedupeNonEmptyStrings(input.conflictingCaseIds);
  if (conflictingCaseIds) {
    branch.conflictingCaseIds = conflictingCaseIds;
  }
  const alternatives = dedupeNonEmptyStrings(input.alternatives);
  if (alternatives) {
    branch.alternatives = alternatives;
  }
  const suggestedActions = normalizeSuggestedActions(input.suggestedActions);
  if (suggestedActions.length > 0) {
    branch.suggestedActions = suggestedActions;
  }
  const unresolvedRunIds = dedupeNonEmptyStrings(input.unresolvedRunIds);
  if (unresolvedRunIds) {
    branch.unresolvedRunIds = unresolvedRunIds;
  }

  return branch;
}

export interface ContractErrorOptions {
  readonly cause?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable?: boolean;
  readonly reason?: string;
}

export class ContractError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly reason?: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, options?: ContractErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ContractError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
    if (options?.reason !== undefined) {
      this.reason = options.reason;
    }
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isContractError(value: unknown): value is ContractError {
  return value instanceof ContractError;
}
