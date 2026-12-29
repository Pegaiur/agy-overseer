// packages/mcp/src/validation-primitives.ts — MCP 外部边界基础断言、错误包装与工作区互斥校验

import {
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  assertOptionalCaseRetention,
  buildMcpErrorResultBranch,
  inferDispatchDefaultPurpose,
  normalizeValidatedEntryPaths,
  normalizeValidatedImagePaths,
  normalizeValidatedScope,
  normalizeValidatedSourceSelection,
  normalizeValidatedSources,
  resolveEffectiveWorkspaceOption,
  validateStandbyEligibility,
  type ErrorCode,
  type McpErrorResultBranch,
  type RunAccess,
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

export function defaultNextActionForError(code: ErrorCode, requestId?: string): string {
  switch (code) {
    case ERROR_CODES.WORKSPACE_REQUIRED:
      return 'provide_workspace';
    case ERROR_CODES.WORKSPACE_AMBIGUOUS:
      return 'select_workspace';
    case ERROR_CODES.BUSY:
      return 'wait';
    case ERROR_CODES.REQUEST_CONFLICT:
      return 'query_request';
    case ERROR_CODES.WRITE_UNCERTAIN:
      return typeof requestId === 'string' && requestId.trim().length > 0
        ? 'query_request'
        : 'query_status';
    case ERROR_CODES.STALE_CONTROL:
    case ERROR_CODES.INSTANCE_MISMATCH:
    case ERROR_CODES.DEADLINE_EXCEEDED:
    case ERROR_CODES.CANCELLED:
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

export interface WrapBusinessErrorOptions {
  /** 该操作是否具备可查 requestId（/v1/peer-ask 与 open_scene 为 false，严禁生成 query_request / retry 或伪造 requestId）。 */
  readonly hasQueryableRequestId?: boolean;
}

const NON_RETRYABLE_STATUS_REASONS: ReadonlySet<string> = new Set([
  'PEER_TIMEOUT',
  'PARENT_STOPPED',
  'PEER_CANCELLED',
  'peer_client_disconnected',
]);

function resolveSafeNextAction(params: {
  readonly code: ErrorCode;
  readonly rawReason?: string;
  readonly detailsNext?: string;
  readonly requestId?: string;
  readonly hasQueryableRequestId: boolean;
}): string {
  const { code, rawReason, detailsNext, requestId, hasQueryableRequestId } = params;
  const hasRealRequestId =
    hasQueryableRequestId && typeof requestId === 'string' && requestId.trim().length > 0;

  if (code === ERROR_CODES.WRITE_UNCERTAIN) {
    return hasRealRequestId ? 'query_request' : 'query_status';
  }
  if (
    code === ERROR_CODES.DEADLINE_EXCEEDED ||
    code === ERROR_CODES.CANCELLED ||
    (rawReason !== undefined && NON_RETRYABLE_STATUS_REASONS.has(rawReason))
  ) {
    return 'query_status';
  }
  const candidate =
    detailsNext ?? defaultNextActionForError(code, hasRealRequestId ? requestId : undefined);
  if (
    candidate === 'query_request' &&
    (!hasQueryableRequestId || (!hasRealRequestId && code !== ERROR_CODES.REQUEST_CONFLICT))
  ) {
    return 'query_status';
  }
  if (!hasQueryableRequestId && candidate === 'retry') {
    return 'query_status';
  }
  return candidate;
}

/** 单源公开 14 字段 MCP 错误分支投影（统一工具业务错、-32001 防递归与 -32000 兜底出口）。 */
export function projectErrorToMcpBranch(
  err: unknown,
  options: WrapBusinessErrorOptions = {},
): McpErrorResultBranch {
  const hasQueryableRequestId = options.hasQueryableRequestId ?? true;
  if (err instanceof ContractError) {
    const details = err.details ?? {};
    const rawRequestId =
      typeof details['requestId'] === 'string' && details['requestId'].trim().length > 0
        ? details['requestId'].trim()
        : undefined;
    const requestId = hasQueryableRequestId ? rawRequestId : undefined;
    const rawReason =
      err.reason ??
      (typeof details['reason'] === 'string' && details['reason'].length > 0
        ? details['reason']
        : undefined);
    // 公开投影层对 WRITE_UNCERTAIN 强制统一规范 reason = 'write_uncertain'（内部 ContractError.reason 保留原始诊断）
    const publicReason =
      err.code === ERROR_CODES.WRITE_UNCERTAIN ? 'write_uncertain' : rawReason;
    const detailsNext =
      typeof details['next'] === 'string' && details['next'].trim().length > 0
        ? details['next'].trim()
        : undefined;
    return buildMcpErrorResultBranch({
      code: err.code,
      message: err.message,
      next: resolveSafeNextAction({
        code: err.code,
        rawReason,
        detailsNext,
        requestId,
        hasQueryableRequestId,
      }),
      requestId,
      reason: publicReason,
      projectId: typeof details['projectId'] === 'string' ? details['projectId'] : undefined,
      checkoutRoot:
        typeof details['checkoutRoot'] === 'string' ? details['checkoutRoot'] : undefined,
      accepted: typeof details['accepted'] === 'boolean' ? details['accepted'] : undefined,
      candidates: extractStringArray(details['candidates']),
      conflictingRunIds: extractStringArray(details['conflictingRunIds']),
      conflictingCaseIds: extractStringArray(details['conflictingCaseIds']),
      alternatives: extractStringArray(details['alternatives']),
      suggestedActions: extractStringArray(details['suggestedActions']),
      unresolvedRunIds: extractStringArray(details['unresolvedRunIds']),
    });
  }

  return buildMcpErrorResultBranch({
    code: ERROR_CODES.INTERNAL_ERROR,
    message: err instanceof Error ? err.message : String(err),
    next: hasQueryableRequestId ? 'retry' : 'query_status',
  });
}

export function wrapBusinessError(
  err: unknown,
  options?: WrapBusinessErrorOptions,
): McpToolCallResult {
  return buildMcpErrorResult(projectErrorToMcpBranch(err, options));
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

/** 可选说明字段校验：允许 undefined 或任意字符串（含空串与纯空白串），拒收非字符串类型。 */
export function assertOptionalAllowEmptyString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new InvalidParamsError(`字段 ${fieldName} 必须为字符串。`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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
    if (typeof item !== 'string') {
      throw new InvalidParamsError(`字段 ${fieldName} 的元素必须为非空字符串。`);
    }
    // 先于 trim 校验原始控制字符，避免提前 trim 吞掉首尾 \n/\r/\t，同时保留合法含空格路径
    if (/[\x00-\x1f\x7f]/.test(item)) {
      throw new InvalidParamsError(`字段 ${fieldName} 的元素禁止包含控制字符。`, {
        code: ERROR_CODES.INVALID_INPUT,
        reason: 'invalid_control_char',
      });
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      throw new InvalidParamsError(`字段 ${fieldName} 的元素必须为非空字符串。`);
    }
    out.push(trimmed);
  }
  return out;
}

export function assertExclusiveWorkspaceSelectors(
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

/** 校验顶层与 config 跨层来源字段（sources / sourceRunId / sourceMode）互斥与一致性，防止跨层绕过或静默丢弃。 */
export function assertCrossLayerSourceSelection(
  top: Record<string, unknown>,
  config: Record<string, unknown> | undefined,
): void {
  if (!config) return;
  const topHasSources = top['sources'] !== undefined;
  const cfgHasSources = config['sources'] !== undefined;
  const topRunId = assertOptionalString(top['sourceRunId'], 'sourceRunId');
  const cfgRunId = assertOptionalString(config['sourceRunId'], 'config.sourceRunId');
  const topMode = assertOptionalString(top['sourceMode'], 'sourceMode');
  const cfgMode = assertOptionalString(config['sourceMode'], 'config.sourceMode');

  if (topHasSources && cfgHasSources) {
    throw new InvalidParamsError('顶层 sources 与 config.sources 不可同时传入，请仅传一处。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'conflicting_source_inputs',
    });
  }
  if (topRunId !== undefined && cfgRunId !== undefined && topRunId !== cfgRunId) {
    throw new InvalidParamsError('顶层 sourceRunId 与 config.sourceRunId 冲突，请仅传一处或保持一致。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'conflicting_source_inputs',
    });
  }
  if (topMode !== undefined && cfgMode !== undefined && topMode !== cfgMode) {
    throw new InvalidParamsError('顶层 sourceMode 与 config.sourceMode 冲突，请仅传一处或保持一致。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'conflicting_source_inputs',
    });
  }
  const hasAnySources = topHasSources || cfgHasSources;
  const mergedRunId = topRunId ?? cfgRunId;
  const mergedMode = topMode ?? cfgMode;
  if (hasAnySources && (mergedRunId !== undefined || mergedMode !== undefined)) {
    throw new InvalidParamsError('sources[] 与 sourceRunId / sourceMode 互斥，禁止跨顶层与 config 同时传入。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'conflicting_source_inputs',
    });
  }
  if (mergedMode !== undefined && mergedRunId === undefined) {
    throw new InvalidParamsError('指定 sourceMode 时必须同时提供 sourceRunId。', {
      code: ERROR_CODES.INVALID_INPUT,
      reason: 'invalid_source_selection',
    });
  }
  const mergedSources = topHasSources ? top['sources'] : cfgHasSources ? config['sources'] : undefined;
  try {
    normalizeValidatedSourceSelection(mergedRunId, mergedMode);
    if (mergedSources !== undefined) {
      normalizeValidatedSources(mergedSources, { sourceRunId: mergedRunId, sourceMode: mergedMode });
    }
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

const RESERVED_WAIT_MODE_WORDS = new Set(['any', 'all']);

/** 校验顶层驱动 mode（非空字符串，显式拒收等待模式保留字 any/all，严禁与 workspace.mode 混淆）。 */
export function assertOptionalDriverMode(value: unknown, fieldName = 'mode'): string | undefined {
  const mode = assertOptionalString(value, fieldName);
  if (mode !== undefined && RESERVED_WAIT_MODE_WORDS.has(mode.toLowerCase())) {
    throw new InvalidParamsError(
      `字段 ${fieldName} 仅用于驱动运行模式覆盖，禁止传入等待模式保留字 "${mode}"（overseer_submit_wait 固定等待 mode="any"；工作区模式请使用 workspace.mode）。`,
      { code: ERROR_CODES.INVALID_INPUT, reason: 'reserved_wait_mode' },
    );
  }
  return mode;
}

export function wrapProtocolValidation<T>(fn: () => T): T {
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

export function assertValidatedEntryPaths(value: unknown): void {
  const arr = assertOptionalStringArray(value, 'entryPaths');
  if (arr === undefined) return;
  wrapProtocolValidation(() => normalizeValidatedEntryPaths(arr));
}

export function assertValidatedImagePaths(value: unknown): void {
  const arr = assertOptionalStringArray(value, 'imagePaths');
  if (arr === undefined) return;
  wrapProtocolValidation(() => normalizeValidatedImagePaths(arr));
}

export function assertValidatedScope(
  value: unknown,
  fieldName = 'scope',
): readonly string[] | undefined {
  const arr = assertOptionalStringArray(value, fieldName);
  if (arr === undefined) return undefined;
  return wrapProtocolValidation(() => normalizeValidatedScope(arr, fieldName));
}

/** MCP 入口静态校验 retention（close / standby）及越权组合 Fail-Closed 拦截（未知槽位交 Sidecar 热读后复检）。 */
export function assertValidatedRetentionEligibility(
  obj: Record<string, unknown>,
  options: {
    readonly config?: Record<string, unknown>;
    readonly template?: string;
    readonly isSingleDispatch?: boolean;
    readonly members?: readonly Record<string, unknown>[];
  } = {},
): void {
  wrapProtocolValidation(() => {
    const topRetention = assertOptionalCaseRetention(obj['retention']);
    const cfgRetention = options.config
      ? assertOptionalCaseRetention(options.config['retention'])
      : undefined;
    if (topRetention !== undefined && cfgRetention !== undefined && topRetention !== cfgRetention) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        '顶层 retention 与 config.retention 冲突，请仅传一处或保持一致。',
        { reason: 'conflicting_retention' },
      );
    }
    const retention = topRetention ?? cfgRetention ?? 'close';
    if (retention !== 'standby') return;

    const template = options.isSingleDispatch ? 'single' : (options.template ?? 'single');
    const members = options.members;
    const memberCount = members ? members.length : 1;
    const wsOpt = resolveEffectiveWorkspaceOption(obj);
    const wsMode = typeof wsOpt?.['mode'] === 'string' ? wsOpt['mode'] : undefined;
    const iso =
      (options.config && typeof options.config['isolation'] === 'string'
        ? options.config['isolation']
        : undefined) ??
      (typeof obj['isolation'] === 'string' ? obj['isolation'] : undefined);
    const workspaceMode = wsMode ?? iso ?? 'direct';

    const firstMember = members?.[0];
    const ephemeral = obj['ephemeral'] === true || firstMember?.['ephemeral'] === true;

    let access: RunAccess | undefined;
    let purpose: string | undefined;
    let explicitAdapter: string | undefined;
    if (options.isSingleDispatch || !members) {
      const explicitPurpose = assertOptionalString(obj['purpose'], 'purpose');
      const slotId =
        assertOptionalString(obj['workerId'], 'workerId') ??
        assertOptionalString(obj['profile'], 'profile');
      const rawAdapter = assertOptionalString(obj['adapter'], 'adapter');
      purpose =
        inferDispatchDefaultPurpose({
          explicitPurpose,
          slotId,
          explicitAdapter: rawAdapter,
        }) ?? 'consult';
      access = purpose === 'implement' ? 'write' : 'read';
      if (rawAdapter) {
        explicitAdapter = rawAdapter;
      } else if (slotId && (CANONICAL_DRIVER_IDS as readonly string[]).includes(slotId)) {
        explicitAdapter = slotId;
      }
    } else if (firstMember) {
      const topPurpose = assertOptionalString(obj['purpose'], 'purpose');
      const mAccess = firstMember['access'];
      const mRole =
        typeof firstMember['role'] === 'string' && firstMember['role'].trim().length > 0
          ? firstMember['role'].trim()
          : undefined;
      const mPurposeRaw =
        typeof firstMember['purpose'] === 'string' && firstMember['purpose'].trim().length > 0
          ? firstMember['purpose'].trim()
          : undefined;
      purpose =
        topPurpose === 'implement' || mPurposeRaw === 'implement'
          ? 'implement'
          : (mPurposeRaw ?? (mRole === 'author' ? 'implement' : topPurpose));
      if (mAccess === 'write' || purpose === 'implement') {
        access = 'write';
      } else if (mAccess === 'read' || typeof purpose === 'string') {
        access = 'read';
      }
      const mAdapter =
        typeof firstMember['adapter'] === 'string' && firstMember['adapter'].trim().length > 0
          ? firstMember['adapter'].trim()
          : undefined;
      const mSlot =
        typeof firstMember['workerId'] === 'string' && firstMember['workerId'].trim().length > 0
          ? firstMember['workerId'].trim()
          : typeof firstMember['profile'] === 'string' && firstMember['profile'].trim().length > 0
            ? firstMember['profile'].trim()
            : undefined;
      if (mAdapter) {
        explicitAdapter = mAdapter;
      } else if (mSlot && (CANONICAL_DRIVER_IDS as readonly string[]).includes(mSlot)) {
        explicitAdapter = mSlot;
      }
    }

    validateStandbyEligibility({
      retention,
      template,
      memberCount,
      purpose,
      access,
      workspaceMode,
      adapter: explicitAdapter,
      ephemeral,
    });
  });
}
