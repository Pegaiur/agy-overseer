// packages/protocol/src/conversation-id.ts — 会话归属标识单源归一化与写边界严格校验（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';

export const MAX_CONVERSATION_ID_LENGTH = 256 as const;
export const CONVERSATION_ID_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const NON_CONTROL_WHITESPACE_CLASS =
  ' \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';

/**
 * 外部写入口共享的 JSON Schema `pattern`（ECMA-262 `/u` 语义）与运行时单源正则源码：
 * 允许首尾非控制空白，去除首尾空白后主体须为 1..256 个非空白且非控制字符的 Unicode 码点。
 * 首尾字符类与主体字符类严格互斥，确定性线性匹配且无回溯风险。
 */
export const CONVERSATION_ID_PATTERN = `^[${NON_CONTROL_WHITESPACE_CLASS}]*[^\\s\\u0000-\\u001f\\u007f-\\u009f]{1,${MAX_CONVERSATION_ID_LENGTH}}[${NON_CONTROL_WHITESPACE_CLASS}]*$`;

const CONVERSATION_ID_VALID_RE = new RegExp(CONVERSATION_ID_PATTERN, 'u');

/**
 * 容错提取并归一化会话 ID（供 _meta 与只读 actor 通道使用，非法时静默返回 undefined）：
 * 拒绝任何控制字符，允许首尾非控制空白，归一化后须为 1..256 个不含空白的 Unicode 码点。
 */
export function sanitizeConversationId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !CONVERSATION_ID_VALID_RE.test(raw)) {
    return undefined;
  }
  return raw.trim();
}

/**
 * 外部写边界严格校验可选 conversationId（去除首尾非控制空白后须为 1..256 个不含控制字符或内部空白的 Unicode 码点）。
 * 仅用于显式写入口（dispatch / case(start) / submit_wait / Sidecar 直调），不应用于历史查询筛选。
 */
export function assertOptionalConversationId(
  raw: unknown,
  fieldName = 'conversationId',
): string | undefined {
  if (raw === undefined) return undefined;
  const sanitized = sanitizeConversationId(raw);
  if (sanitized === undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${fieldName} 必须为 1–${MAX_CONVERSATION_ID_LENGTH} 个 Unicode 码点且不含控制字符或内部空白的非空字符串。`,
      {
        reason: 'invalid_conversation_id',
        details: { field: fieldName, maxLength: MAX_CONVERSATION_ID_LENGTH },
      },
    );
  }
  return sanitized;
}

/** 从只读 actor 信封容错提取当前调用方会话 ID（缺失、空白或非法时返回 null，永不抛错）。 */
export function extractActorConversationId(
  actor?: Readonly<Record<string, unknown>>,
): string | null {
  return sanitizeConversationId(actor?.['conversationId']) ?? null;
}
