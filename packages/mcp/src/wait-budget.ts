// packages/mcp/src/wait-budget.ts — overseer_wait 512 KiB 4 步精确 UTF-8 JSON-RPC 字节预算裁剪

import {
  ERROR_CODES,
  buildMcpErrorResultBranch,
  type WaitItem,
  type WaitOutput,
} from '@ovsr/protocol';
import {
  buildMcpErrorResult,
  buildMcpSuccessResult,
  type McpToolCallResult,
} from './validation.ts';

export const MAX_WAIT_RPC_BYTES = 512 * 1024;

export interface WaitBudgetOptions {
  readonly maxBytes?: number;
  readonly rpcId?: string | number | null;
}

function measureRpcBytes(result: McpToolCallResult, rpcId: string | number | null): number {
  const envelope = {
    jsonrpc: '2.0',
    id: rpcId,
    result,
  };
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8');
}

function truncateString(value: string | undefined, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function withItemTextLimit(item: WaitItem, maxChars: number | null): WaitItem {
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(item)) {
    if (key === 'summary' || key === 'reason') {
      if (maxChars === null) continue;
      const truncated = truncateString(val as string | undefined, maxChars);
      if (truncated !== undefined) next[key] = truncated;
      continue;
    }
    if (val !== undefined) next[key] = val;
  }
  return next as unknown as WaitItem;
}

function buildStep2Item(
  item: WaitItem,
  exitMode: 'full' | 'compact' | 'drop',
): WaitItem {
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(item)) {
    if (key === 'summary' || key === 'reason') continue;
    if (key === 'exit') {
      if (exitMode === 'drop' || !item.exit) continue;
      if (exitMode === 'compact') {
        next['exit'] = { class: item.exit.class, reason: item.exit.reason };
      } else {
        next['exit'] = item.exit;
      }
      continue;
    }
    if (key === 'unresolvedRunIds') {
      if (exitMode === 'drop') continue;
      if (val !== undefined) next[key] = val;
      continue;
    }
    if (val !== undefined) next[key] = val;
  }
  return next as unknown as WaitItem;
}

function buildStep3Item(item: WaitItem): WaitItem {
  return {
    ref: item.ref,
    kind: item.kind,
    state: item.state,
  };
}

/**
 * 按完整 JSON-RPC 响应（含 content[0].text 与 structuredContent）UTF-8 字节数执行 4 步裁剪：
 * - 未超 512 KiB：原样返回（不置 truncated）；
 * - Step 1：缩 summary/reason（120 -> 40 -> 删），保留 exit 与 unresolvedRunIds；
 * - Step 2：aliases=[]、删 summary/reason，依次尝试 完整 exit -> { class, reason } -> 同删 exit 与 unresolvedRunIds；
 * - Step 3：每项仅留 { ref, kind, state }；
 * - Step 4：返回 13 字段 TOO_LARGE, next: 'refresh'。
 */
export function fitWaitOutputToBudget(
  output: WaitOutput,
  options: WaitBudgetOptions = {},
): McpToolCallResult {
  const maxBytes = options.maxBytes ?? MAX_WAIT_RPC_BYTES;
  const rpcId = options.rpcId ?? 0;

  const tryCandidate = (candidate: WaitOutput): McpToolCallResult | null => {
    const res = buildMcpSuccessResult(candidate);
    return measureRpcBytes(res, rpcId) <= maxBytes ? res : null;
  };

  // 0. 原样尝试
  const direct = tryCandidate(output);
  if (direct) return direct;

  // Step 1: 缩 summary/reason (120 -> 40 -> 删)，保留 exit 与 unresolvedRunIds
  for (const limit of [120, 40, null] as const) {
    const step1: WaitOutput = {
      ...output,
      items: output.items.map((item) => withItemTextLimit(item, limit)),
      truncated: true,
    };
    const hit = tryCandidate(step1);
    if (hit) return hit;
  }

  // Step 2: aliases=[]、删 summary/reason，依次尝试完整 exit -> { class, reason } -> 同删 exit 与 unresolvedRunIds
  for (const exitMode of ['full', 'compact', 'drop'] as const) {
    const step2: WaitOutput = {
      ...output,
      aliases: [],
      items: output.items.map((item) => buildStep2Item(item, exitMode)),
      truncated: true,
    };
    const hit = tryCandidate(step2);
    if (hit) return hit;
  }

  // Step 3: 仅留 { ref, kind, state }
  const step3WithNext: WaitOutput = {
    ...output,
    aliases: [],
    items: output.items.map(buildStep3Item),
    truncated: true,
  };
  const hit3a = tryCandidate(step3WithNext);
  if (hit3a) return hit3a;

  const step3Minimal: WaitOutput = {
    ...output,
    aliases: [],
    nextWait: null,
    items: output.items.map(buildStep3Item),
    truncated: true,
  };
  const hit3b = tryCandidate(step3Minimal);
  if (hit3b) return hit3b;

  // Step 4: 返回 TOO_LARGE, next: 'refresh'
  return buildMcpErrorResult(
    buildMcpErrorResultBranch({
      code: ERROR_CODES.TOO_LARGE,
      message: `overseer_wait 响应裁剪后仍超出 ${maxBytes} 字节预算，请拆分目标或改用 query 刷新。`,
      next: 'refresh',
      reason: 'wait_response_too_large',
    }),
  );
}
