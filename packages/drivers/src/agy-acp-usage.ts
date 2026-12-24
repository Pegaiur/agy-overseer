// packages/drivers/src/agy-acp-usage.ts — AGY 原生 Wire usageSummary 收集器（零文件读取、绝不伪造 0）

import type { UsageSummary } from '@ovsr/protocol';

const CUMULATIVE_KEYS = [
  'inputTokens',
  'cachedReadTokens',
  'cachedWriteTokens',
  'outputTokens',
  'thoughtTokens',
  'totalTokens',
] as const;

type CumulativeKey = (typeof CUMULATIVE_KEYS)[number];

type PartialCumulative = Partial<Record<CumulativeKey, number>>;

const FIELD_ALIASES: Readonly<Record<CumulativeKey, readonly string[]>> = {
  inputTokens: ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'],
  cachedReadTokens: [
    'cachedReadTokens',
    'cached_read_tokens',
    'cacheReadTokens',
    'cache_read_tokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
  ],
  cachedWriteTokens: [
    'cachedWriteTokens',
    'cached_write_tokens',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens',
  ],
  outputTokens: ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'],
  thoughtTokens: ['thoughtTokens', 'thought_tokens', 'reasoningTokens', 'reasoning_tokens'],
  totalTokens: ['totalTokens', 'total_tokens'],
};

const STEP_DELTA_KEYS: readonly CumulativeKey[] = [
  'inputTokens',
  'cachedReadTokens',
  'outputTokens',
  'totalTokens',
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function extractCumulative(raw: unknown): PartialCumulative {
  const rec = asRecord(raw);
  if (!rec) return {};
  const out: PartialCumulative = {};
  for (const key of CUMULATIVE_KEYS) {
    for (const alias of FIELD_ALIASES[key]) {
      const parsed = toNonNegativeInt(rec[alias]);
      if (parsed !== undefined) {
        out[key] = parsed;
        break;
      }
    }
  }
  return out;
}

function hasAnyField(cum: PartialCumulative): boolean {
  return CUMULATIVE_KEYS.some((key) => cum[key] !== undefined);
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function computeHitRate(
  inputTokens: number | undefined,
  cachedReadTokens: number | undefined,
): number | undefined {
  if (inputTokens === undefined || cachedReadTokens === undefined) return undefined;
  const denom = inputTokens + cachedReadTokens;
  if (denom <= 0) return undefined;
  return round4(cachedReadTokens / denom);
}

/**
 * AGY 原生 Wire 用量跟踪器：
 * - 仅消费 session/prompt.result.usage 与 usage_update._meta.antigravity.turnUsage（零文件读取）；
 * - 保留真实 0，缺失字段一律省略，绝不伪造 0；
 * - 具备单调性保护、maxContextTokens、steps、cacheHitRate、firstStepCacheHitRate 与保守 cacheDropCount。
 */
export class AgyWireUsageTracker {
  #trusted: PartialCumulative = {};
  #hasTrusted = false;
  #maxContextTokens: number | undefined;
  #steps = 0;
  #firstStepCacheHitRate: number | undefined;
  #cacheDropCount = 0;
  #cacheDropAmbiguous = false;
  #pendingMissingCachedReadSteps = 0;
  #lastSeenCachedRead: number | undefined;

  observeUpdate(update: unknown): void {
    const rec = asRecord(update);
    if (!rec) return;

    const updateType =
      typeof rec['sessionUpdate'] === 'string'
        ? rec['sessionUpdate']
        : typeof rec['type'] === 'string'
          ? rec['type']
          : '';
    // 严格仅消费 usage_update 帧，禁止将 tool_call 等其他更新中的 _meta 计入用量
    if (updateType !== 'usage_update') {
      return;
    }

    const used = toNonNegativeInt(rec['used']);
    if (used !== undefined) {
      this.#maxContextTokens =
        this.#maxContextTokens === undefined ? used : Math.max(this.#maxContextTokens, used);
    }

    const meta = asRecord(rec['_meta']);
    const antigravity = asRecord(meta?.['antigravity']);
    const turnUsage = antigravity?.['turnUsage'];
    const incoming = extractCumulative(turnUsage);
    if (!hasAnyField(incoming)) return;

    // 仅在双方均有字段时检查单调性；任一共享字段回退即视为基准重置，绝不计为正向步骤
    if (this.#hasTrusted) {
      const regressed = CUMULATIVE_KEYS.some(
        (key) =>
          incoming[key] !== undefined &&
          this.#trusted[key] !== undefined &&
          incoming[key]! < this.#trusted[key]!,
      );
      if (regressed) {
        if (this.#pendingMissingCachedReadSteps > 0) {
          this.#cacheDropAmbiguous = true;
        }
        this.#trusted = { ...incoming };
        this.#pendingMissingCachedReadSteps = 0;
        this.#lastSeenCachedRead = incoming.cachedReadTokens;
        return;
      }
    }

    const prev: PartialCumulative = this.#hasTrusted ? this.#trusted : {};
    const isPositiveStep = STEP_DELTA_KEYS.some((key) => {
      const nextVal = incoming[key];
      if (nextVal === undefined) return false;
      const prevVal = prev[key] ?? 0;
      return nextVal > prevVal;
    });

    if (isPositiveStep) {
      this.#steps += 1;

      if (this.#steps === 1) {
        this.#firstStepCacheHitRate = computeHitRate(
          incoming.inputTokens,
          incoming.cachedReadTokens,
        );
      } else {
        const prevInput = prev.inputTokens;
        const nextInput = incoming.inputTokens;
        const inputIncreased =
          nextInput !== undefined && prevInput !== undefined && nextInput > prevInput;
        const inputMissingOrFirstSeen =
          nextInput === undefined || (nextInput !== undefined && prevInput === undefined);

        if (incoming.cachedReadTokens !== undefined) {
          if (this.#pendingMissingCachedReadSteps > 0) {
            if (
              this.#lastSeenCachedRead !== undefined &&
              incoming.cachedReadTokens === this.#lastSeenCachedRead
            ) {
              this.#cacheDropCount += this.#pendingMissingCachedReadSteps;
            } else {
              this.#cacheDropAmbiguous = true;
            }
            this.#pendingMissingCachedReadSteps = 0;
          }

          if (inputIncreased) {
            if (
              this.#lastSeenCachedRead !== undefined &&
              incoming.cachedReadTokens === this.#lastSeenCachedRead
            ) {
              this.#cacheDropCount += 1;
            } else if (this.#lastSeenCachedRead === undefined) {
              this.#cacheDropAmbiguous = true;
            }
          } else if (inputMissingOrFirstSeen) {
            // 首帧缺 inputTokens 而次帧首次出现，无法归属每步增量，保守省略 cacheDropCount
            this.#cacheDropAmbiguous = true;
          }
        } else if (inputIncreased) {
          // 缺失 cachedReadTokens：暂挂待后续累计值核实是否持平
          this.#pendingMissingCachedReadSteps += 1;
        } else {
          this.#cacheDropAmbiguous = true;
        }
      }
    } else if (
      incoming.cachedReadTokens !== undefined &&
      this.#pendingMissingCachedReadSteps > 0
    ) {
      if (
        this.#lastSeenCachedRead !== undefined &&
        incoming.cachedReadTokens === this.#lastSeenCachedRead
      ) {
        this.#cacheDropCount += this.#pendingMissingCachedReadSteps;
      } else {
        this.#cacheDropAmbiguous = true;
      }
      this.#pendingMissingCachedReadSteps = 0;
    }

    // 合并可信累计值：缺失字段保留旧可信值
    const merged: PartialCumulative = { ...this.#trusted };
    for (const key of CUMULATIVE_KEYS) {
      if (incoming[key] !== undefined) {
        merged[key] = incoming[key];
      }
    }
    this.#trusted = merged;
    this.#hasTrusted = true;
    if (incoming.cachedReadTokens !== undefined) {
      this.#lastSeenCachedRead = incoming.cachedReadTokens;
    }
  }

  finalize(finalUsageRaw?: unknown): UsageSummary | undefined {
    const finalCum = extractCumulative(finalUsageRaw);
    const hasFinal = hasAnyField(finalCum);
    const hasObserved = this.#hasTrusted && hasAnyField(this.#trusted);

    if (!hasFinal && !hasObserved) {
      return undefined;
    }

    // 逐字段优先终帧，缺失才回退最后可信累计值
    const resolved: PartialCumulative = {};
    for (const key of CUMULATIVE_KEYS) {
      const val = finalCum[key] ?? this.#trusted[key];
      if (val !== undefined) {
        resolved[key] = val;
      }
    }

    // 检测终帧是否存在未观测尾步（含 trusted 缺失该字段但终帧出现正值的情形）
    let hasUnobservedTail = false;
    if (hasFinal) {
      if (!hasObserved) {
        hasUnobservedTail = STEP_DELTA_KEYS.some((k) => (finalCum[k] ?? 0) > 0);
      } else {
        hasUnobservedTail = STEP_DELTA_KEYS.some(
          (k) =>
            finalCum[k] !== undefined &&
            ((this.#trusted[k] === undefined && finalCum[k]! > 0) ||
              (this.#trusted[k] !== undefined && finalCum[k]! > this.#trusted[k]!)),
        );
      }
    }

    // 若尚有未核实的缺失 cachedRead 步骤，先尝试用终帧 cachedReadTokens 核实
    let effectiveDropCount = this.#cacheDropCount;
    let dropAmbiguous = this.#cacheDropAmbiguous;
    if (this.#pendingMissingCachedReadSteps > 0) {
      if (
        finalCum.cachedReadTokens !== undefined &&
        this.#lastSeenCachedRead !== undefined &&
        finalCum.cachedReadTokens === this.#lastSeenCachedRead
      ) {
        effectiveDropCount += this.#pendingMissingCachedReadSteps;
      } else {
        dropAmbiguous = true;
      }
    }

    const summary: {
      source: 'acp_wire' | 'acp_wire_partial';
      inputTokens?: number;
      cachedReadTokens?: number;
      cachedWriteTokens?: number;
      outputTokens?: number;
      thoughtTokens?: number;
      totalTokens?: number;
      maxContextTokens?: number;
      steps?: number;
      cacheHitRate?: number;
      firstStepCacheHitRate?: number;
      cacheDropCount?: number;
    } = {
      source: hasFinal ? 'acp_wire' : 'acp_wire_partial',
    };

    for (const key of CUMULATIVE_KEYS) {
      if (resolved[key] !== undefined) {
        summary[key] = resolved[key];
      }
    }

    if (this.#maxContextTokens !== undefined) {
      summary.maxContextTokens = this.#maxContextTokens;
    }
    if (this.#steps > 0) {
      summary.steps = this.#steps;
    }

    const hitRate = computeHitRate(resolved.inputTokens, resolved.cachedReadTokens);
    if (hitRate !== undefined) {
      summary.cacheHitRate = hitRate;
    }
    if (this.#firstStepCacheHitRate !== undefined) {
      summary.firstStepCacheHitRate = this.#firstStepCacheHitRate;
    }

    // 终帧存在未观测尾步时严禁误报 cacheDropCount: 0，已证实的正数可保留
    if (!dropAmbiguous && this.#steps >= 2) {
      if (!hasUnobservedTail || effectiveDropCount > 0) {
        summary.cacheDropCount = effectiveDropCount;
      }
    } else if (effectiveDropCount > 0 && !dropAmbiguous) {
      summary.cacheDropCount = effectiveDropCount;
    }

    return summary;
  }
}
