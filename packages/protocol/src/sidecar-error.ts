// packages/protocol/src/sidecar-error.ts — Sidecar HTTP 错误信封单源编解码（透传内部 retryable，不扩公开 14 字段）

import { ContractError, ERROR_CODES, type ErrorCode } from './errors.ts';

const ERROR_CODE_SET: ReadonlySet<string> = new Set(Object.values(ERROR_CODES));

/** Sidecar HTTP 错误载荷契约（内部传输信封，retryable 仅限于内部与 Sidecar 信封）。 */
export interface SidecarErrorWirePayload {
  readonly code: ErrorCode;
  readonly message: string;
  readonly reason?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 将内部异常序列化为 Sidecar HTTP 错误载荷，完整透传内部 retryable 语义。 */
export function serializeSidecarError(
  err: unknown,
  fallbackMessage = 'Sidecar 调用返回错误。',
): SidecarErrorWirePayload {
  if (err instanceof ContractError) {
    return {
      code: err.code,
      message: err.message.length > 0 ? err.message : fallbackMessage,
      ...(err.reason ? { reason: err.reason } : {}),
      retryable: err.retryable,
      ...(err.details ? { details: err.details } : {}),
    };
  }
  const message =
    err instanceof Error && err.message.length > 0 ? err.message : fallbackMessage;
  return {
    code: ERROR_CODES.INTERNAL_ERROR,
    message,
    retryable: false,
  };
}

/** 将 Sidecar 单个 error 对象反序列化为 ContractError（兼容缺省 retryable 的旧版 Sidecar）。 */
export function parseSidecarErrorPayload(
  rawError: unknown,
  fallbackMessage = 'Sidecar 调用返回错误。',
): ContractError {
  const errObj = isPlainRecord(rawError) ? rawError : {};
  const rawCode = typeof errObj['code'] === 'string' ? errObj['code'] : ERROR_CODES.INTERNAL_ERROR;
  const code = ERROR_CODE_SET.has(rawCode)
    ? (rawCode as ErrorCode)
    : ERROR_CODES.INTERNAL_ERROR;
  const message =
    typeof errObj['message'] === 'string' && errObj['message'].length > 0
      ? errObj['message']
      : fallbackMessage;
  const reason =
    typeof errObj['reason'] === 'string' && errObj['reason'].length > 0
      ? errObj['reason']
      : undefined;
  const retryable = typeof errObj['retryable'] === 'boolean' ? errObj['retryable'] : false;
  const details = isPlainRecord(errObj['details']) ? errObj['details'] : undefined;
  return new ContractError(code, message, { reason, retryable, details });
}

/** 尝试从 Sidecar 响应信封 `{ ok: false, error: ... }` 解析 ContractError；缺合法 error 对象返回 null。 */
export function tryParseSidecarError(
  body: unknown,
  fallbackMessage = 'Sidecar 调用返回错误。',
): ContractError | null {
  if (!isPlainRecord(body) || !isPlainRecord(body['error'])) {
    return null;
  }
  return parseSidecarErrorPayload(body['error'], fallbackMessage);
}

/** 从 Sidecar 响应信封反序列化 ContractError；格式缺损时回退 INTERNAL_ERROR。 */
export function deserializeSidecarError(
  body: unknown,
  fallbackMessage = 'Sidecar 调用返回错误。',
): ContractError {
  return (
    tryParseSidecarError(body, fallbackMessage) ??
    new ContractError(ERROR_CODES.INTERNAL_ERROR, fallbackMessage)
  );
}
