// packages/protocol/src/errors.ts — 跨边界稳定错误码与 ContractError

export const ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  BUSY: 'BUSY',
  REQUEST_CONFLICT: 'REQUEST_CONFLICT',
  SIDECAR_UNAVAILABLE: 'SIDECAR_UNAVAILABLE',
  SIDECAR_PROTOCOL: 'SIDECAR_PROTOCOL',
  INSTANCE_MISMATCH: 'INSTANCE_MISMATCH',
  WRITE_UNCERTAIN: 'WRITE_UNCERTAIN',
  RECURSION_BLOCKED: 'RECURSION_BLOCKED',
  DRIVER_UNAVAILABLE: 'DRIVER_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const);

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ContractErrorOptions {
  readonly cause?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable?: boolean;
}

export class ContractError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, options?: ContractErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ContractError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isContractError(value: unknown): value is ContractError {
  return value instanceof ContractError;
}
