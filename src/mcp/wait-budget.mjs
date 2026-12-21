// v3.0 MCP 等待响应预算核算与 4 级降级裁剪纯模块。
import { ERROR_CODES } from '../shared/contract.mjs';
import { WAIT_MAX_RESPONSE_BYTES } from '../shared/wait.mjs';

export const WAIT_TOO_LARGE_HINT = '请缩减批次或按原 requestId 回查。';

const ZERO_COUNTS = Object.freeze({
  total: 0,
  pending: 0,
  settled: 0,
  awaiting_human: 0,
  superseded: 0,
  error: 0,
});

function truncateStr(value, maxLen) {
  if (typeof value !== 'string') return undefined;
  if (value.length <= maxLen) return value;
  return maxLen <= 1 ? value.slice(0, maxLen) : `${value.slice(0, maxLen - 1)}…`;
}

export function computeCounts(items) {
  const counts = { ...ZERO_COUNTS, total: items.length };
  for (const item of items) {
    if (Object.hasOwn(counts, item.state)) {
      counts[item.state] += 1;
    }
  }
  return counts;
}

export function measureFullJsonRpcBytes(rpcId, payload) {
  const rpcEnvelope = {
    jsonrpc: '2.0',
    id: rpcId,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      ...(payload.ok ? {} : { isError: true }),
    },
  };
  return Buffer.byteLength(JSON.stringify(rpcEnvelope), 'utf8');
}

/**
 * 按完整 JSON-RPC UTF-8 字节核算 512 KiB 预算并分级降级：
 * - ① 优先压缩 summary / reason（保留 exit 与 unresolvedRunIds）；
 * - ② 裁剪 aliases 与 advisories 详情并按需压缩 exit（完整 -> class/reason -> 移除可选详情），置 truncated: true；
 * - ③ 收缩每项为 { ref, kind, state }（保留合法 nextWait）；
 * - ④ submit_wait 绝不因 TOO_LARGE 丢已受理事实（保留最小回执或 error 项）；
 *      仅 overseer_wait 超限退 TOO_LARGE。
 */
export function fitWaitResponseBudget({
  rpcId = 0,
  payload,
  isSubmitWait = false,
  submittedRequestId = null,
  minimalReceipt = null,
  maxResponseBytes = WAIT_MAX_RESPONSE_BYTES,
}) {
  if (measureFullJsonRpcBytes(rpcId, payload) <= maxResponseBytes) {
    return payload;
  }

  const baseData = payload.data;
  const cloneItems = (fn) => baseData.items.map(fn);

  // ① 压缩 summary / reason
  for (const maxLen of [120, 40, 0]) {
    const step1 = {
      ok: true,
      data: {
        ...baseData,
        items: cloneItems((item) => {
          const out = { ...item };
          if (maxLen === 0) {
            delete out.summary;
            delete out.reason;
          } else {
            if (out.summary !== undefined) out.summary = truncateStr(out.summary, maxLen);
            if (out.reason !== undefined) out.reason = truncateStr(out.reason, maxLen);
          }
          return out;
        }),
        truncated: true,
      },
    };
    if (measureFullJsonRpcBytes(rpcId, step1) <= maxResponseBytes) {
      return step1;
    }
  }

  // ② 裁 aliases 与 advisories 详情，按需压缩 exit（完整 -> class/reason -> 移除可选详情）
  const baseStep2Data = {
    ...baseData,
    aliases: [],
    truncated: true,
  };
  delete baseStep2Data.advisories;
  const step2ItemMappers = [
    (item) => {
      const out = { ...item };
      delete out.summary;
      delete out.reason;
      return out;
    },
    (item) => {
      const out = { ...item };
      delete out.summary;
      delete out.reason;
      if (out.exit && typeof out.exit === 'object') {
        if (typeof out.exit.class === 'string' && typeof out.exit.reason === 'string') {
          out.exit = { class: out.exit.class, reason: out.exit.reason };
        } else {
          delete out.exit;
        }
      }
      return out;
    },
    (item) => {
      const out = { ...item };
      delete out.summary;
      delete out.reason;
      delete out.exit;
      delete out.unresolvedRunIds;
      return out;
    },
  ];
  for (const mapItem of step2ItemMappers) {
    const step2 = {
      ok: true,
      data: {
        ...baseStep2Data,
        items: cloneItems(mapItem),
      },
    };
    if (measureFullJsonRpcBytes(rpcId, step2) <= maxResponseBytes) {
      return step2;
    }
  }

  // ③ 收缩项为最小三元组 { ref, kind, state }，保留合法 nextWait 与最小回执
  const step3Receipt = isSubmitWait && minimalReceipt ? minimalReceipt : undefined;
  const step3Data = {
    tool: baseData.tool,
    mode: baseData.mode,
    timedOut: baseData.timedOut,
    cancelled: baseData.cancelled,
    items: cloneItems((item) => ({
      ref: item.ref,
      kind: item.kind,
      state: item.state,
    })),
    aliases: [],
    counts: baseData.counts,
    nextWait: baseData.nextWait,
    ...(step3Receipt ? { receipt: step3Receipt } : {}),
    truncated: true,
  };
  const step3 = { ok: true, data: step3Data };
  if (measureFullJsonRpcBytes(rpcId, step3) <= maxResponseBytes) {
    return step3;
  }

  // ④ 终极兜底（全部候选均做完整 JSON-RPC UTF-8 字节计量）
  if (isSubmitWait) {
    const candidates = [];
    if (minimalReceipt) {
      candidates.push({
        ok: true,
        data: {
          tool: 'overseer_submit_wait',
          mode: baseData.mode,
          timedOut: baseData.timedOut,
          cancelled: false,
          items: [],
          aliases: [],
          counts: { ...ZERO_COUNTS },
          nextWait: null,
          receipt: minimalReceipt,
          truncated: true,
        },
      });
      const essentialReceipt = {
        ...(typeof minimalReceipt.requestId === 'string'
          ? { requestId: minimalReceipt.requestId }
          : submittedRequestId
            ? { requestId: submittedRequestId }
            : {}),
        ...(typeof minimalReceipt.runId === 'string' ? { runId: minimalReceipt.runId } : {}),
        ...(typeof minimalReceipt.caseId === 'string' ? { caseId: minimalReceipt.caseId } : {}),
      };
      if (Object.keys(essentialReceipt).length > 0) {
        candidates.push({
          ok: true,
          data: {
            tool: 'overseer_submit_wait',
            mode: baseData.mode,
            timedOut: baseData.timedOut,
            cancelled: false,
            items: [],
            aliases: [],
            counts: { ...ZERO_COUNTS },
            nextWait: null,
            receipt: essentialReceipt,
            truncated: true,
          },
        });
      }
    } else if (submittedRequestId) {
      candidates.push({
        ok: true,
        data: {
          tool: 'overseer_submit_wait',
          mode: baseData.mode,
          timedOut: baseData.timedOut,
          cancelled: false,
          items: [{ ref: submittedRequestId, kind: 'request', state: 'error', errorCode: ERROR_CODES.TOO_LARGE }],
          aliases: [],
          counts: { ...ZERO_COUNTS, total: 1, error: 1 },
          nextWait: null,
          truncated: true,
        },
      });
    }

    for (const candidate of candidates) {
      if (measureFullJsonRpcBytes(rpcId, candidate) <= maxResponseBytes) {
        return candidate;
      }
    }
    if (candidates.length > 0) {
      return candidates[candidates.length - 1];
    }
  }

  return {
    ok: false,
    error: {
      code: ERROR_CODES.TOO_LARGE,
      message: `等待响应超过 512 KiB 上限，${WAIT_TOO_LARGE_HINT}`,
      next: 'refresh',
    },
  };
}
