// packages/store/src/return-holds.ts — cases.return_holds_json 预扣、消耗、退还与防双退原语

import { ContractError, ERROR_CODES } from '@ovsr/protocol';

export type ReturnHoldsMap = Record<string, number>;

/** 解析 cases.return_holds_json（兼容旧 '[]' 归一化为空对象 {}，仅保留正整数项）。 */
export function parseReturnHolds(raw: string | null | undefined): ReturnHoldsMap {
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: ReturnHoldsMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeReturnHolds(holds: Readonly<ReturnHoldsMap>): string {
  const sorted: ReturnHoldsMap = {};
  for (const key of Object.keys(holds).sort()) {
    const val = holds[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 1) {
      sorted[key] = val;
    }
  }
  return JSON.stringify(sorted);
}

/** 登记 askPostId 的返航预扣额度（默认 1，防重复登记同一 askPostId）。 */
export function reserveReturnHold(
  current: Readonly<ReturnHoldsMap>,
  askPostId: number,
  amount = 1,
): ReturnHoldsMap {
  if (!Number.isSafeInteger(askPostId) || askPostId < 1 || !Number.isSafeInteger(amount) || amount < 1) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '非法的 returnHold 参数。', {
      reason: 'invalid_return_hold',
    });
  }
  const key = String(askPostId);
  if (current[key] !== undefined && current[key]! >= 1) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `askPostId=${askPostId} 已存在未消费的返航预扣额度。`,
      { reason: 'duplicate_return_hold', details: { askPostId } },
    );
  }
  return { ...current, [key]: amount };
}

/** 消费 askPostId 对应的返航预扣额度（不足抛 INVALID_INPUT/return_hold_insufficient 供 SAVEPOINT 局部回滚）。 */
export function consumeReturnHold(
  current: Readonly<ReturnHoldsMap>,
  askPostId: number,
): ReturnHoldsMap {
  const key = String(askPostId);
  const held = current[key] ?? 0;
  if (held < 1) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `askPostId=${askPostId} 缺少可用返航预扣额度。`,
      {
        reason: 'return_hold_insufficient',
        details: { reason: 'return_hold_insufficient', askPostId },
      },
    );
  }
  const next: ReturnHoldsMap = { ...current };
  if (held === 1) delete next[key];
  else next[key] = held - 1;
  return next;
}

/** 退还 askPostId 的返航预扣额度（幂等防双退：不存在时返回 refunded=0）。 */
export function refundReturnHold(
  current: Readonly<ReturnHoldsMap>,
  askPostId: number,
): { readonly refunded: number; readonly nextHolds: ReturnHoldsMap } {
  const key = String(askPostId);
  const held = current[key] ?? 0;
  if (held < 1) {
    return { refunded: 0, nextHolds: { ...current } };
  }
  const next: ReturnHoldsMap = { ...current };
  delete next[key];
  return { refunded: held, nextHolds: next };
}

/** 已消费 hold 的返航 Run 在发送前失败时恢复 hold（幂等防重复恢复）。 */
export function restoreReturnHoldOnPreSendFailure(
  current: Readonly<ReturnHoldsMap>,
  askPostId: number,
): { readonly restored: boolean; readonly nextHolds: ReturnHoldsMap } {
  const key = String(askPostId);
  if ((current[key] ?? 0) >= 1) {
    return { restored: false, nextHolds: { ...current } };
  }
  return { restored: true, nextHolds: { ...current, [key]: 1 } };
}
