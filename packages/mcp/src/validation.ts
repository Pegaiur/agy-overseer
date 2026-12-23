// packages/mcp/src/validation.ts — MCP 外部边界封闭校验、salon. 前缀拦截与 13 字段错误包装

import {
  ContractError,
  ERROR_CODES,
  buildMcpErrorResultBranch,
  type ErrorCode,
  type McpErrorResultBranch,
} from '@ovsr/protocol';

/** 本地参数校验异常：映射到 JSON-RPC -32602（Invalid params）。 */
export class InvalidParamsError extends Error {
  readonly code = -32602 as const;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'InvalidParamsError';
    this.details = details;
  }
}

export interface McpToolSuccessEnvelope {
  readonly ok: true;
  readonly data: unknown;
}

export interface McpToolErrorEnvelope {
  readonly ok: false;
  readonly error: McpErrorResultBranch;
}

export interface McpToolCallResult {
  readonly isError?: boolean;
  readonly structuredContent: McpToolSuccessEnvelope | McpToolErrorEnvelope;
  readonly content: readonly [{ readonly type: 'text'; readonly text: string }];
}

export function buildMcpSuccessResult(data: unknown): McpToolCallResult {
  const structuredContent: McpToolSuccessEnvelope = { ok: true, data };
  return {
    structuredContent,
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
  };
}

export function buildMcpErrorResult(branch: McpErrorResultBranch): McpToolCallResult {
  const structuredContent: McpToolErrorEnvelope = { ok: false, error: branch };
  return {
    isError: true,
    structuredContent,
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
  };
}

function defaultNextActionForError(code: ErrorCode): string {
  switch (code) {
    case ERROR_CODES.WORKSPACE_REQUIRED:
      return 'provide_workspace';
    case ERROR_CODES.WORKSPACE_AMBIGUOUS:
      return 'select_workspace';
    case ERROR_CODES.BUSY:
      return 'wait';
    case ERROR_CODES.REQUEST_CONFLICT:
    case ERROR_CODES.WRITE_UNCERTAIN:
      return 'query_request';
    case ERROR_CODES.STALE_CONTROL:
    case ERROR_CODES.INSTANCE_MISMATCH:
      return 'query_status';
    case ERROR_CODES.SIDECAR_OFFLINE:
    case ERROR_CODES.SIDECAR_UNAVAILABLE:
    case ERROR_CODES.SIDECAR_PROTOCOL:
      return 'check_sidecar';
    case ERROR_CODES.TOO_LARGE:
      return 'refresh';
    default:
      return 'retry';
  }
}

function extractStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return items.length > 0 ? items : undefined;
}

export function wrapBusinessError(err: unknown): McpToolCallResult {
  if (err instanceof ContractError) {
    const details = err.details ?? {};
    const branch = buildMcpErrorResultBranch({
      code: err.code,
      message: err.message,
      next:
        typeof details['next'] === 'string' && details['next'].length > 0
          ? details['next']
          : defaultNextActionForError(err.code),
      requestId: typeof details['requestId'] === 'string' ? details['requestId'] : undefined,
      reason:
        err.reason ??
        (typeof details['reason'] === 'string' ? details['reason'] : undefined),
      projectId: typeof details['projectId'] === 'string' ? details['projectId'] : undefined,
      checkoutRoot:
        typeof details['checkoutRoot'] === 'string' ? details['checkoutRoot'] : undefined,
      accepted: typeof details['accepted'] === 'boolean' ? details['accepted'] : undefined,
      candidates: extractStringArray(details['candidates']),
      conflictingRunIds: extractStringArray(details['conflictingRunIds']),
      alternatives: extractStringArray(details['alternatives']),
      suggestedActions: extractStringArray(details['suggestedActions']),
      unresolvedRunIds: extractStringArray(details['unresolvedRunIds']),
    });
    return buildMcpErrorResult(branch);
  }

  const branch = buildMcpErrorResultBranch({
    code: ERROR_CODES.INTERNAL_ERROR,
    message: err instanceof Error ? err.message : String(err),
    next: 'retry',
  });
  return buildMcpErrorResult(branch);
}

export function assertPlainObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError(`${label} 必须为 JSON 对象。`);
  }
  return value as Record<string, unknown>;
}

export function assertClosedKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  label: string,
): void {
  const unknownKeys = Object.keys(obj).filter((k) => !allowedKeys.has(k));
  if (unknownKeys.length > 0) {
    throw new InvalidParamsError(`${label} 包含未授权字段：${unknownKeys.join(', ')}`, {
      unknownKeys,
    });
  }
}

/** 外部写操作 requestId 严禁以 salon. 为前缀（忽略大小写）。 */
export function assertExternalWriteRequestId(requestId: unknown): string | undefined {
  if (requestId === undefined) return undefined;
  if (typeof requestId !== 'string' || requestId.trim().length === 0) {
    throw new InvalidParamsError('requestId 必须为非空字符串。');
  }
  const trimmed = requestId.trim();
  if (/^salon\./i.test(trimmed)) {
    throw new InvalidParamsError('外部写请求禁止使用保留的 salon. 前缀作为 requestId。', {
      reason: 'reserved_request_id_prefix',
    });
  }
  return trimmed;
}

export function assertOptionalString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidParamsError(`字段 ${fieldName} 必须为非空字符串。`);
  }
  return value.trim();
}

export function assertRequiredString(value: unknown, fieldName: string): string {
  const s = assertOptionalString(value, fieldName);
  if (!s) {
    throw new InvalidParamsError(`缺少必填字符串字段：${fieldName}`);
  }
  return s;
}

export function assertOptionalBoolean(
  value: unknown,
  fieldName: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new InvalidParamsError(`字段 ${fieldName} 必须为布尔值。`);
  }
  return value;
}

export function assertOptionalPositiveInt(
  value: unknown,
  fieldName: string,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidParamsError(`字段 ${fieldName} 必须为 [${min}, ${max}] 范围内的整数。`);
  }
  return value;
}

export function assertOptionalStringArray(
  value: unknown,
  fieldName: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new InvalidParamsError(`字段 ${fieldName} 必须为字符串数组。`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new InvalidParamsError(`字段 ${fieldName} 的元素必须为非空字符串。`);
    }
    out.push(item.trim());
  }
  return out;
}

const DISPATCH_KEYS = new Set([
  'brief',
  'adapter',
  'workerId',
  'purpose',
  'title',
  'ephemeral',
  'entryPaths',
  'imagePaths',
  'sessionKey',
  'memoryKey',
  'projectPath',
  'cwd',
  'projectId',
  'requestId',
  'maxRuns',
  'actorSubject',
  'conversationId',
]);

const CASE_KEYS = new Set([
  'action',
  'template',
  'caseId',
  'runId',
  'requestId',
  'expectedRevision',
  'confirmedStopped',
  'reason',
  'brief',
  'adapter',
  'workerId',
  'purpose',
  'title',
  'ephemeral',
  'entryPaths',
  'imagePaths',
  'sessionKey',
  'memoryKey',
  'projectPath',
  'cwd',
  'projectId',
  'maxRuns',
  'actorSubject',
  'conversationId',
]);

const QUERY_KEYS = new Set([
  'view',
  'requestId',
  'runId',
  'caseId',
  'projectId',
  'status',
  'state',
  'limit',
  'cursor',
]);

const STOP_KEYS = new Set([
  'requestId',
  'runId',
  'caseId',
  'expectedRevision',
  'reason',
]);

function assertExclusiveWorkspaceSelectors(
  projectPath: string | undefined,
  cwd: string | undefined,
  projectId: string | undefined,
): void {
  if ((projectPath !== undefined || cwd !== undefined) && projectId !== undefined) {
    throw new InvalidParamsError(
      'projectPath（或 cwd）与 projectId 互斥，禁止同时传入。',
      {
        code: ERROR_CODES.INVALID_INPUT,
        reason: 'conflicting_workspace_selectors',
      },
    );
  }
}

export function validateDispatchInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_dispatch');
  assertClosedKeys(obj, DISPATCH_KEYS, 'overseer_dispatch');
  assertRequiredString(obj['brief'], 'brief');
  assertExternalWriteRequestId(obj['requestId']);
  assertOptionalString(obj['adapter'], 'adapter');
  assertOptionalString(obj['workerId'], 'workerId');
  assertOptionalString(obj['purpose'], 'purpose');
  assertOptionalString(obj['title'], 'title');
  assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
  assertOptionalStringArray(obj['entryPaths'], 'entryPaths');
  assertOptionalStringArray(obj['imagePaths'], 'imagePaths');
  assertOptionalString(obj['sessionKey'], 'sessionKey');
  assertOptionalString(obj['memoryKey'], 'memoryKey');
  const projectPath = assertOptionalString(obj['projectPath'], 'projectPath');
  const cwd = assertOptionalString(obj['cwd'], 'cwd');
  const projectId = assertOptionalString(obj['projectId'], 'projectId');
  assertExclusiveWorkspaceSelectors(projectPath, cwd, projectId);
  assertOptionalPositiveInt(obj['maxRuns'], 'maxRuns', 1, 100);
  assertOptionalString(obj['actorSubject'], 'actorSubject');
  assertOptionalString(obj['conversationId'], 'conversationId');
  return obj;
}

export function validateCaseInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_case');
  assertClosedKeys(obj, CASE_KEYS, 'overseer_case');
  const action = assertRequiredString(obj['action'], 'action');
  assertExternalWriteRequestId(obj['requestId']);
  assertOptionalString(obj['template'], 'template');
  assertOptionalString(obj['caseId'], 'caseId');
  assertOptionalString(obj['runId'], 'runId');
  assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);
  assertOptionalBoolean(obj['confirmedStopped'], 'confirmedStopped');
  assertOptionalString(obj['reason'], 'reason');
  // 所有 case 动作统一强校验工作区选择器类型与互斥，禁止在 pause/close/release 等动作绕过互斥约束
  const projectPath = assertOptionalString(obj['projectPath'], 'projectPath');
  const cwd = assertOptionalString(obj['cwd'], 'cwd');
  const projectId = assertOptionalString(obj['projectId'], 'projectId');
  assertExclusiveWorkspaceSelectors(projectPath, cwd, projectId);
  if (action === 'start') {
    assertRequiredString(obj['brief'], 'brief');
    assertOptionalString(obj['adapter'], 'adapter');
    assertOptionalString(obj['workerId'], 'workerId');
    assertOptionalString(obj['purpose'], 'purpose');
    assertOptionalString(obj['title'], 'title');
    assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
    assertOptionalStringArray(obj['entryPaths'], 'entryPaths');
    assertOptionalStringArray(obj['imagePaths'], 'imagePaths');
    assertOptionalString(obj['sessionKey'], 'sessionKey');
    assertOptionalString(obj['memoryKey'], 'memoryKey');
    assertOptionalPositiveInt(obj['maxRuns'], 'maxRuns', 1, 100);
    assertOptionalString(obj['actorSubject'], 'actorSubject');
    assertOptionalString(obj['conversationId'], 'conversationId');
  } else if (action === 'pause' || action === 'close') {
    assertRequiredString(obj['caseId'], 'caseId');
  } else if (action === 'release') {
    assertRequiredString(obj['runId'], 'runId');
  }
  return obj;
}

export function validateQueryInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_query');
  assertClosedKeys(obj, QUERY_KEYS, 'overseer_query');
  const view = assertOptionalString(obj['view'], 'view') ?? 'projects';
  assertOptionalString(obj['requestId'], 'requestId');
  assertOptionalString(obj['runId'], 'runId');
  assertOptionalString(obj['caseId'], 'caseId');
  assertOptionalString(obj['projectId'], 'projectId');
  assertOptionalString(obj['status'], 'status');
  assertOptionalString(obj['state'], 'state');
  assertOptionalPositiveInt(obj['limit'], 'limit', 1, 100);
  assertOptionalString(obj['cursor'], 'cursor');

  if (view === 'request') {
    assertRequiredString(obj['requestId'], 'requestId');
  } else if (view === 'status' || view === 'detail') {
    assertRequiredString(obj['runId'], 'runId');
  } else if (view === 'case_status' || view === 'case_detail') {
    assertRequiredString(obj['caseId'], 'caseId');
  }
  return obj;
}

export function validateStopInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_stop');
  assertClosedKeys(obj, STOP_KEYS, 'overseer_stop');
  assertExternalWriteRequestId(obj['requestId']);
  const runId = assertOptionalString(obj['runId'], 'runId');
  const caseId = assertOptionalString(obj['caseId'], 'caseId');
  if (!runId && !caseId) {
    throw new InvalidParamsError('overseer_stop 必须指定 runId 或 caseId。');
  }
  assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);
  assertOptionalString(obj['reason'], 'reason');
  return obj;
}
