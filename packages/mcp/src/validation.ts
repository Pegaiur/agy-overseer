// packages/mcp/src/validation.ts — MCP 外部边界封闭校验、salon. 前缀拦截与 13 字段错误包装

import {
  ContractError,
  ERROR_CODES,
  buildMcpErrorResultBranch,
  normalizeValidatedEntryPaths,
  normalizeValidatedImagePaths,
  normalizeValidatedScope,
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

const WORKSPACE_OPTION_KEYS = new Set(['mode', 'workspaceId', 'scope']);

function wrapProtocolValidation<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ContractError) {
      throw new InvalidParamsError(err.message, {
        code: err.code,
        ...(err.reason ? { reason: err.reason } : {}),
      });
    }
    throw err;
  }
}

function assertValidatedEntryPaths(value: unknown): void {
  const arr = assertOptionalStringArray(value, 'entryPaths');
  if (arr === undefined) return;
  wrapProtocolValidation(() => normalizeValidatedEntryPaths(arr));
}

function assertValidatedImagePaths(value: unknown): void {
  const arr = assertOptionalStringArray(value, 'imagePaths');
  if (arr === undefined) return;
  wrapProtocolValidation(() => normalizeValidatedImagePaths(arr));
}

function assertValidatedScope(value: unknown, fieldName = 'scope'): readonly string[] | undefined {
  const arr = assertOptionalStringArray(value, fieldName);
  if (arr === undefined) return undefined;
  return wrapProtocolValidation(() => normalizeValidatedScope(arr, fieldName));
}

function assertValidatedDispatchExtras(obj: Record<string, unknown>): void {
  assertValidatedEntryPaths(obj['entryPaths']);
  assertValidatedImagePaths(obj['imagePaths']);
  const topScope = assertValidatedScope(obj['scope'], 'scope');
  const sourceRunId = assertOptionalString(obj['sourceRunId'], 'sourceRunId');
  const sourceMode = assertOptionalString(obj['sourceMode'], 'sourceMode');
  if (sourceMode !== undefined && sourceMode !== 'default' && sourceMode !== 'changes') {
    throw new InvalidParamsError(`字段 sourceMode 仅允许 default 或 changes。`);
  }
  if (sourceMode === 'changes' && !sourceRunId) {
    throw new InvalidParamsError("sourceMode='changes' 必须配对提供 sourceRunId。");
  }

  const isolation = assertOptionalString(obj['isolation'], 'isolation');
  if (isolation !== undefined && isolation !== 'direct' && isolation !== 'worktree') {
    throw new InvalidParamsError('字段 isolation 仅允许 direct 或 worktree。');
  }

  let effectiveWorkspaceMode: string = isolation ?? 'direct';
  if (obj['workspace'] !== undefined) {
    if (!obj['workspace'] || typeof obj['workspace'] !== 'object' || Array.isArray(obj['workspace'])) {
      throw new InvalidParamsError('字段 workspace 必须为 JSON 对象。');
    }
    const wsObj = obj['workspace'] as Record<string, unknown>;
    assertClosedKeys(wsObj, WORKSPACE_OPTION_KEYS, 'workspace');
    const wsMode = assertRequiredString(wsObj['mode'], 'workspace.mode');
    if (wsMode !== 'direct' && wsMode !== 'worktree' && wsMode !== 'reuse') {
      throw new InvalidParamsError('字段 workspace.mode 仅允许 direct、worktree 或 reuse。');
    }
    const wsId = assertOptionalString(wsObj['workspaceId'], 'workspace.workspaceId');
    if (wsMode === 'reuse' && !wsId) {
      throw new InvalidParamsError("workspace.mode='reuse' 必须提供 workspace.workspaceId。");
    }
    if (isolation !== undefined && isolation !== wsMode) {
      throw new InvalidParamsError(`isolation=${isolation} 与 workspace.mode=${wsMode} 冲突。`);
    }
    effectiveWorkspaceMode = wsMode;
    const wsScope = assertValidatedScope(wsObj['scope'], 'workspace.scope');
    if (
      topScope &&
      wsScope &&
      (topScope.length !== wsScope.length || topScope.some((v, idx) => v !== wsScope[idx]))
    ) {
      throw new InvalidParamsError('scope 与 workspace.scope 冲突，请仅传一处或保持一致。');
    }
  }

  const purpose = assertOptionalString(obj['purpose'], 'purpose') ?? 'consult';
  if (effectiveWorkspaceMode === 'worktree' && purpose !== 'implement') {
    throw new InvalidParamsError(
      "仅显式 worktree 写成员（purpose='implement'）允许新建独立工作树，只读成员请使用 direct 或 reuse。",
    );
  }

  assertOptionalString(obj['resumeSessionId'], 'resumeSessionId');
  assertOptionalString(obj['sessionId'], 'sessionId');
  assertOptionalBoolean(obj['keepSessionDir'], 'keepSessionDir');
  assertOptionalString(obj['model'], 'model');
  assertOptionalString(obj['thoughtLevel'], 'thoughtLevel');
  assertOptionalString(obj['mode'], 'mode');
}

const DISPATCH_KEYS = new Set([
  'brief',
  'adapter',
  'workerId',
  'profile',
  'purpose',
  'title',
  'ephemeral',
  'threadId',
  'memoryScope',
  'hermesHome',
  'entryPaths',
  'imagePaths',
  'scope',
  'sourceRunId',
  'sourceMode',
  'isolation',
  'workspace',
  'resumeSessionId',
  'sessionId',
  'keepSessionDir',
  'model',
  'thoughtLevel',
  'mode',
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
  'members',
  'config',
  'protocolVersion',
  'maxRuns',
  'maxReworks',
  'startMode',
  'independentReview',
  'peerMode',
  'salonEnd',
  'maxRounds',
  'codexDefaultEphemeral',
  'threadId',
  'adapter',
  'workerId',
  'profile',
  'memoryScope',
  'hermesHome',
  'purpose',
  'title',
  'ephemeral',
  'entryPaths',
  'imagePaths',
  'scope',
  'sourceRunId',
  'sourceMode',
  'isolation',
  'workspace',
  'workspaceId',
  'resumeSessionId',
  'sessionId',
  'keepSessionDir',
  'model',
  'thoughtLevel',
  'mode',
  'sessionKey',
  'memoryKey',
  'projectPath',
  'cwd',
  'workspacePath',
  'targetPath',
  'projectId',
  'actorSubject',
  'conversationId',
  'next',
  'message',
  'extraRuns',
  'targetMembers',
  'summary',
  'acceptVersion',
  'reviewId',
  'note',
]);

const QUERY_KEYS = new Set([
  'view',
  'requestId',
  'runId',
  'postId',
  'caseId',
  'projectId',
  'conversationId',
  'adapter',
  'status',
  'state',
  'template',
  'threadId',
  'kind',
  'offset',
  'limit',
  'cursor',
  'detail',
  'afterPostId',
  'includeActivity',
  'includeWorkers',
]);

const VALID_QUERY_VIEWS = new Set([
  'projects',
  'list',
  'detail',
  'status',
  'artifact',
  'request',
  'reconcile',
  'case_list',
  'case_detail',
  'case_status',
]);

const VALID_CASE_ACTIONS = new Set(['start', 'pause', 'resume', 'close', 'release']);
const VALID_RESUME_NEXT = new Set(['continue', 'review', 'rework', 'publish']);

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
  assertOptionalString(obj['profile'], 'profile');
  assertOptionalString(obj['purpose'], 'purpose');
  assertOptionalString(obj['title'], 'title');
  assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
  assertOptionalString(obj['threadId'], 'threadId');
  if (obj['memoryScope'] !== null) {
    assertOptionalString(obj['memoryScope'], 'memoryScope');
  }
  assertOptionalString(obj['hermesHome'], 'hermesHome');
  assertValidatedDispatchExtras(obj);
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
  if (!VALID_CASE_ACTIONS.has(action)) {
    throw new InvalidParamsError(`无效的 overseer_case.action：${action}`);
  }
  assertRequiredString(obj['requestId'], 'requestId');
  assertExternalWriteRequestId(obj['requestId']);
  const template = assertOptionalString(obj['template'], 'template');
  assertOptionalString(obj['caseId'], 'caseId');
  assertOptionalString(obj['runId'], 'runId');
  assertOptionalPositiveInt(obj['expectedRevision'], 'expectedRevision', 1);
  assertOptionalBoolean(obj['confirmedStopped'], 'confirmedStopped');
  assertOptionalString(obj['reason'], 'reason');
  const projectPath = assertOptionalString(obj['projectPath'], 'projectPath');
  const cwd = assertOptionalString(obj['cwd'], 'cwd');
  const workspacePath = assertOptionalString(obj['workspacePath'], 'workspacePath');
  const targetPath = assertOptionalString(obj['targetPath'], 'targetPath');
  const projectId = assertOptionalString(obj['projectId'], 'projectId');
  assertExclusiveWorkspaceSelectors(projectPath ?? workspacePath ?? targetPath, cwd, projectId);

  if (action === 'start') {
    assertRequiredString(obj['brief'], 'brief');
    const isMembersStart =
      (template && template !== 'single') || Array.isArray(obj['members']);
    if (isMembersStart) {
      if (
        template &&
        template !== 'single' &&
        template !== 'consult' &&
        template !== 'review_loop' &&
        template !== 'salon'
      ) {
        throw new InvalidParamsError(`无效的 template：${template}`);
      }
      if (!Array.isArray(obj['members']) || obj['members'].length < 1 || obj['members'].length > 8) {
        throw new InvalidParamsError('模板 start 传入 members 时必须提供 1–8 项数组。');
      }
      assertOptionalPositiveInt(obj['maxRuns'], 'maxRuns', 1, 64);
      if (obj['maxReworks'] !== undefined) {
        assertOptionalPositiveInt(obj['maxReworks'], 'maxReworks', 0, 16);
      }
      if (obj['maxRounds'] !== undefined && obj['maxRounds'] !== null) {
        assertOptionalPositiveInt(obj['maxRounds'], 'maxRounds', 1, 32);
      }
      assertValidatedEntryPaths(obj['entryPaths']);
      assertValidatedImagePaths(obj['imagePaths']);
      assertValidatedScope(obj['scope'], 'scope');
    } else {
      assertOptionalString(obj['adapter'], 'adapter');
      assertOptionalString(obj['workerId'], 'workerId');
      assertOptionalString(obj['purpose'], 'purpose');
      assertOptionalString(obj['title'], 'title');
      assertOptionalBoolean(obj['ephemeral'], 'ephemeral');
      assertValidatedDispatchExtras(obj);
      assertOptionalString(obj['sessionKey'], 'sessionKey');
      assertOptionalString(obj['memoryKey'], 'memoryKey');
      assertOptionalPositiveInt(obj['maxRuns'], 'maxRuns', 1, 100);
    }
    assertOptionalString(obj['actorSubject'], 'actorSubject');
    assertOptionalString(obj['conversationId'], 'conversationId');
  } else if (action === 'pause') {
    assertRequiredString(obj['caseId'], 'caseId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case pause 必须提供 expectedRevision >= 1。');
    }
  } else if (action === 'resume') {
    assertRequiredString(obj['caseId'], 'caseId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case resume 必须提供 expectedRevision >= 1。');
    }
    const next = assertOptionalString(obj['next'], 'next');
    if (next !== undefined && !VALID_RESUME_NEXT.has(next)) {
      throw new InvalidParamsError(`无效的 resume.next：${next}`);
    }
    if (obj['message'] !== undefined) {
      if (typeof obj['message'] !== 'string' || obj['message'].length < 1 || obj['message'].length > 16384) {
        throw new InvalidParamsError('resume.message 长度必须为 1–16384 字符。');
      }
    }
    if (obj['extraRuns'] !== undefined) {
      assertOptionalPositiveInt(obj['extraRuns'], 'extraRuns', 0, 32);
    }
    const targetMembers = assertOptionalStringArray(obj['targetMembers'], 'targetMembers');
    if (targetMembers !== undefined && (targetMembers.length < 1 || targetMembers.length > 8)) {
      throw new InvalidParamsError('resume.targetMembers 长度必须为 1–8 项。');
    }
  } else if (action === 'close') {
    assertRequiredString(obj['caseId'], 'caseId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case close 必须提供 expectedRevision >= 1。');
    }
    assertOptionalString(obj['summary'], 'summary');
    if (obj['acceptVersion'] !== undefined) {
      const av = obj['acceptVersion'];
      const validNum = typeof av === 'number' && Number.isSafeInteger(av) && av >= 1;
      const validStr = typeof av === 'string' && av.trim().length > 0;
      if (!validNum && !validStr) {
        throw new InvalidParamsError('acceptVersion 必须为正整数 Post ID 或非空 Run ID。');
      }
    }
    if (obj['reviewId'] !== undefined) {
      const rv = obj['reviewId'];
      const validNum = typeof rv === 'number' && Number.isSafeInteger(rv) && rv >= 1;
      const validStr = typeof rv === 'string' && rv.trim().length > 0;
      if (!validNum && !validStr) {
        throw new InvalidParamsError('reviewId 必须为正整数 Post ID 或非空 Run ID。');
      }
    }
  } else if (action === 'release') {
    assertRequiredString(obj['caseId'], 'caseId');
    assertRequiredString(obj['runId'], 'runId');
    if (obj['expectedRevision'] === undefined) {
      throw new InvalidParamsError('case release 必须提供 expectedRevision >= 1。');
    }
    assertOptionalString(obj['workspaceId'], 'workspaceId');
    assertOptionalString(obj['note'], 'note');
  }
  return obj;
}

export function validateQueryInput(raw: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'overseer_query');
  assertClosedKeys(obj, QUERY_KEYS, 'overseer_query');
  const view = assertOptionalString(obj['view'], 'view') ?? 'projects';
  if (!VALID_QUERY_VIEWS.has(view)) {
    throw new InvalidParamsError(`无效的 overseer_query.view：${view}`);
  }
  assertOptionalString(obj['requestId'], 'requestId');
  assertOptionalString(obj['runId'], 'runId');
  assertOptionalPositiveInt(obj['postId'], 'postId', 1);
  assertOptionalString(obj['caseId'], 'caseId');
  assertOptionalString(obj['projectId'], 'projectId');
  assertOptionalString(obj['conversationId'], 'conversationId');
  assertOptionalString(obj['adapter'], 'adapter');
  assertOptionalString(obj['status'], 'status');
  assertOptionalString(obj['state'], 'state');
  assertOptionalString(obj['template'], 'template');
  assertOptionalString(obj['threadId'], 'threadId');
  assertOptionalString(obj['cursor'], 'cursor');
  assertOptionalBoolean(obj['includeActivity'], 'includeActivity');
  assertOptionalBoolean(obj['includeWorkers'], 'includeWorkers');

  const detail = assertOptionalString(obj['detail'], 'detail');
  if (detail !== undefined && detail !== 'compact' && detail !== 'full') {
    throw new InvalidParamsError("字段 detail 仅允许 'compact' 或 'full'。");
  }
  if (obj['afterPostId'] !== undefined) {
    assertOptionalPositiveInt(obj['afterPostId'], 'afterPostId', 0);
  }
  if (obj['offset'] !== undefined) {
    assertOptionalPositiveInt(obj['offset'], 'offset', 0);
  }

  if (view === 'artifact') {
    const hasRun = obj['runId'] !== undefined;
    const hasPost = obj['postId'] !== undefined;
    if (hasRun === hasPost) {
      throw new InvalidParamsError('query(artifact) 必须且仅能提供 runId 或 postId 之一。');
    }
    const kind = assertOptionalString(obj['kind'], 'kind');
    if (kind !== undefined && kind !== 'report' && kind !== 'diff') {
      throw new InvalidParamsError("query(artifact).kind 仅允许 'report' 或 'diff'。");
    }
    assertOptionalPositiveInt(obj['limit'], 'limit', 4, 65536);
  } else if (view === 'case_detail') {
    assertRequiredString(obj['caseId'], 'caseId');
    assertOptionalPositiveInt(obj['limit'], 'limit', 1, 500);
  } else if (view === 'list' || view === 'case_list') {
    assertOptionalPositiveInt(obj['limit'], 'limit', 1, 50);
  } else {
    assertOptionalPositiveInt(obj['limit'], 'limit', 1, 100);
  }

  if (view === 'request') {
    assertRequiredString(obj['requestId'], 'requestId');
  } else if (view === 'status' || view === 'detail' || view === 'reconcile') {
    assertRequiredString(obj['runId'], 'runId');
  } else if (view === 'case_status') {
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
