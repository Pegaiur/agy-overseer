// packages/protocol/src/conversation-id.ts — 会话归属标识单源归一化与写边界严格校验（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';

export const MAX_CONVERSATION_ID_LENGTH = 256 as const;
export const CONVERSATION_ID_CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

/**
 * 容错提取并归一化会话 ID（供 _meta 与只读 actor 通道使用，非法时静默返回 undefined）：
 * 拒绝控制字符，去除首尾空白后要求 1..256 字符且不含内部空白。
 */
export function sanitizeConversationId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || CONVERSATION_ID_CONTROL_CHAR_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CONVERSATION_ID_LENGTH || /\s/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * 外部写边界严格校验可选 conversationId（去除首尾空白后必须满足 1..256 字符且不含控制字符或内部空白）。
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
      `字段 ${fieldName} 必须为 1–${MAX_CONVERSATION_ID_LENGTH} 字符且不含控制字符或内部空白的非空字符串。`,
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
