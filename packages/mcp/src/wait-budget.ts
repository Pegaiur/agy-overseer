// packages/mcp/src/wait-budget.ts — 512 KiB 4 步精确 UTF-8 JSON-RPC 字节预算裁剪（含 Step 4 submit_wait 保底回执与普通工具门禁）

import {
  ERROR_CODES,
  buildMcpErrorResultBranch,
  type SubmitWaitReceipt,
  type WaitCounts,
  type WaitItem,
  type WaitOutput,
} from '@ovsr/protocol';
import {
  buildMcpErrorResult,
  buildMcpSuccessResult,
  type McpToolCallResult,
} from './validation.ts';

export const MAX_WAIT_RPC_BYTES = 512 * 1024;
export const MAX_NORMAL_RPC_BYTES = 512 * 1024;

export interface WaitBudgetOptions {
  readonly maxBytes?: number;
  readonly rpcId?: string | number | null;
  readonly submittedRequestId?: string;
}

const ZERO_WAIT_COUNTS: WaitCounts = Object.freeze({
  total: 0,
  pending: 0,
  settled: 0,
  standby: 0,
  superseded: 0,
  error: 0,
});

const MINIMAL_RECEIPT_KEYS = [
  'requestId',
  'runId',
  'workerId',
  'caseId',
  'requestSegment',
  'requestWaitId',
  'segment',
  'waitId',
  'state',
  'status',
  'executed',
] as const;

const ESSENTIAL_RECEIPT_KEYS = ['requestId', 'runId', 'workerId', 'caseId'] as const;

/** Step 1 与 Step 2 共享剥离的重型元数据与增量观测摘要键（保住 revision 与 exit，防止 Step 2 独立构造时复活已剥离字段）。 */
const STEP1_AND_STEP2_STRIPPED_ITEM_KEYS: ReadonlySet<string> = new Set([
  'selectedReports',
  'executionSummary',
  'updatedAt',
  'liveness',
  'activeRunCount',
  'activeRuns',
  'warnings',
  'configDiagnostics',
]);

export function measureRpcBytes(result: McpToolCallResult, rpcId: string | number | null): number {
  const envelope = {
    jsonrpc: '2.0',
    id: rpcId,
    result,
  };
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8');
}

/** 普通工具统一 512 KiB 响应门禁（超限返 14 字段 TOO_LARGE / next: "refresh"；绝不用于覆盖 submit_wait 保底回执）。 */
export function enforceNormalRpcBudget(
  result: McpToolCallResult,
  options: { readonly maxBytes?: number; readonly rpcId?: string | number | null } = {},
): McpToolCallResult {
  const maxBytes = options.maxBytes ?? MAX_NORMAL_RPC_BYTES;
  const rpcId = options.rpcId ?? 0;
  if (measureRpcBytes(result, rpcId) <= maxBytes) {
    return result;
  }
  return buildMcpErrorResult(
    buildMcpErrorResultBranch({
      code: ERROR_CODES.TOO_LARGE,
      message: `MCP 工具响应超过 ${maxBytes} 字节上限，请缩小分页或刷新视图。`,
      next: 'refresh',
      reason: 'response_too_large',
    }),
  );
}

function truncateString(value: string | undefined, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function pickMinimalReceipt(receipt: SubmitWaitReceipt | undefined): SubmitWaitReceipt | undefined {
  if (!receipt) return undefined;
  const src = receipt as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of MINIMAL_RECEIPT_KEYS) {
    if (src[key] !== undefined) {
      out[key] = src[key];
    }
  }
  return typeof out['requestId'] === 'string' && out['requestId'].length > 0
    ? (out as unknown as SubmitWaitReceipt)
    : undefined;
}

function pickEssentialReceipt(receipt: SubmitWaitReceipt | undefined): SubmitWaitReceipt | undefined {
  if (!receipt) return undefined;
  const src = receipt as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ESSENTIAL_RECEIPT_KEYS) {
    if (src[key] !== undefined) {
      out[key] = src[key];
    }
  }
  return typeof out['requestId'] === 'string' && out['requestId'].length > 0
    ? (out as unknown as SubmitWaitReceipt)
    : undefined;
}

function withItemTextLimit(item: WaitItem, maxChars: number | null | undefined): WaitItem {
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(item)) {
    if (STEP1_AND_STEP2_STRIPPED_ITEM_KEYS.has(key)) continue;
    if (key === 'summary' || key === 'reason') {
      if (maxChars === null) continue;
      if (maxChars === undefined) {
        if (val !== undefined) next[key] = val;
        continue;
      }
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
    if (
      key === 'summary' ||
      key === 'reason' ||
      STEP1_AND_STEP2_STRIPPED_ITEM_KEYS.has(key)
    ) {
      continue;
    }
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

function omitAdvisories(output: WaitOutput): WaitOutput {
  const { advisories: _drop, ...rest } = output;
  return rest;
}

/**
 * 按完整 JSON-RPC 响应（含 rpcId、content[0].text 与 structuredContent）UTF-8 字节数执行 4 步裁剪：
 * - 未超预算：原样返回（不置 truncated）；
 * - Step 1：缩 summary/reason（120 -> 40 -> 删），保留 exit 与 unresolvedRunIds；
 * - Step 2：aliases=[]、删 advisories/summary/reason，依次尝试完整 exit -> { class, reason } -> 同删 exit 与 unresolvedRunIds；
 * - Step 3：每项仅留 { ref, kind, state }，保留 counts、合法 nextWait 与最小 receipt；
 * - Step 4：
 *   - overseer_wait 返回 14 字段 TOO_LARGE / next: 'refresh'；
 *   - overseer_submit_wait 依次尝试 最小 receipt -> 必要 receipt { requestId, runId?, caseId? } -> 无回执仅 requestId 项，
 *     候选全部超预算仍返回最后一个候选（绝不丢弃已受理事实）。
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

  // Step 1: 优先剥离 selectedReports/executionSummary，再缩 summary/reason (保留 -> 120 -> 40 -> 删)，保住 revision 与 exit/unresolvedRunIds
  for (const limit of [undefined, 120, 40, null] as const) {
    const step1: WaitOutput = {
      ...output,
      items: output.items.map((item) => withItemTextLimit(item, limit)),
      truncated: true,
    };
    const hit = tryCandidate(step1);
    if (hit) return hit;
  }

  // Step 2: 共享剥离 selectedReports/executionSummary，aliases=[]、删 advisories/summary/reason，保留 revision，依次尝试完整 exit -> { class, reason } -> 同删 exit 与 unresolvedRunIds
  const withoutAdvisories = omitAdvisories(output);
  for (const exitMode of ['full', 'compact', 'drop'] as const) {
    const step2: WaitOutput = {
      ...withoutAdvisories,
      aliases: [],
      items: output.items.map((item) => buildStep2Item(item, exitMode)),
      truncated: true,
    };
    const hit = tryCandidate(step2);
    if (hit) return hit;
  }

  // Step 3: 仅留 { ref, kind, state }，保留 counts、合法 nextWait、可用的最小 receipt（绝不在 Step 3 丢弃合法 nextWait）
  const minimalReceipt = pickMinimalReceipt(output.receipt);
  const { receipt: _dropReceipt, ...step3Base } = withoutAdvisories;
  const step3WithNext: WaitOutput = {
    ...step3Base,
    aliases: [],
    items: output.items.map(buildStep3Item),
    ...(minimalReceipt ? { receipt: minimalReceipt } : {}),
    truncated: true,
  };
  const hit3 = tryCandidate(step3WithNext);
  if (hit3) return hit3;

  // Step 4: overseer_submit_wait 保底回执（有回执仅尝试最小回执->必要回执，无回执才退回仅 requestId 项；候选全超限仍返最后候选）
  if (output.tool === 'overseer_submit_wait') {
    const fallbackCandidates: WaitOutput[] = [];
    const essentialReceipt = pickEssentialReceipt(output.receipt);

    if (minimalReceipt || essentialReceipt) {
      if (minimalReceipt) {
        fallbackCandidates.push({
          tool: 'overseer_submit_wait',
          mode: output.mode,
          timedOut: output.timedOut,
          cancelled: false,
          items: [],
          aliases: [],
          counts: ZERO_WAIT_COUNTS,
          nextWait: null,
          receipt: minimalReceipt,
          truncated: true,
        });
      }
      if (essentialReceipt) {
        fallbackCandidates.push({
          tool: 'overseer_submit_wait',
          mode: output.mode,
          timedOut: output.timedOut,
          cancelled: false,
          items: [],
          aliases: [],
          counts: ZERO_WAIT_COUNTS,
          nextWait: null,
          receipt: essentialReceipt,
          truncated: true,
        });
      }
    } else {
      const fallbackRequestId =
        typeof options.submittedRequestId === 'string' && options.submittedRequestId.length > 0
          ? options.submittedRequestId
          : undefined;
      if (fallbackRequestId) {
        fallbackCandidates.push({
          tool: 'overseer_submit_wait',
          mode: output.mode,
          timedOut: output.timedOut,
          cancelled: false,
          items: [
            {
              ref: fallbackRequestId,
              kind: 'request',
              state: 'error',
              errorCode: ERROR_CODES.TOO_LARGE,
            },
          ],
          aliases: [],
          counts: {
            total: 1,
            pending: 0,
            settled: 0,
            standby: 0,
            superseded: 0,
            error: 1,
          },
          nextWait: null,
          truncated: true,
        });
      }
    }

    for (const candidate of fallbackCandidates) {
      const hit = tryCandidate(candidate);
      if (hit) return hit;
    }
    if (fallbackCandidates.length > 0) {
      // 全部候选仍超预算时强制返回最后一个保底候选，严禁丢弃已受理事实
      return buildMcpSuccessResult(fallbackCandidates[fallbackCandidates.length - 1]!);
    }
  }

  // 通用 Step 4: 返回 14 字段 TOO_LARGE, next: 'refresh'
  return buildMcpErrorResult(
    buildMcpErrorResultBranch({
      code: ERROR_CODES.TOO_LARGE,
      message: `${output.tool} 响应裁剪后仍超出 ${maxBytes} 字节预算，请拆分目标或改用 query 刷新。`,
      next: 'refresh',
      reason: 'wait_response_too_large',
    }),
  );
}
