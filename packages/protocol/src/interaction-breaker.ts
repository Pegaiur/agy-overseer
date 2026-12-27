// packages/protocol/src/interaction-breaker.ts — 三驱动共享交互拒收双阈值熔断器（零 node:*、零 DOM）

import type { InteractionSummary } from './driver-policy.ts';

/** 允许连续被拒收的最大次数（第 6 次触发连续熔断）。 */
export const DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS = 5 as const;

/** 允许累计被拒收的最大次数（第 16 次触发累计熔断，累计计数永不清零）。 */
export const DEFAULT_MAX_TOTAL_INTERACTION_DENIALS = 15 as const;

export const MAX_INTERACTION_TOOL_LABEL_CHARS = 80 as const;

export type InteractionBreakerLimitKind = 'consecutive' | 'total';

export interface InteractionBreakerOptions {
  /** 允许连续拒收的最大次数（默认 5；超过该值即第 maxConsecutive + 1 次触发熔断）。 */
  readonly maxConsecutive?: number;
  /** 允许累计拒收的最大次数（默认 15；永不清零，第 maxTotal + 1 次触发熔断）。 */
  readonly maxTotal?: number;
  readonly now?: () => number;
}

export interface RecordInteractionDenialInput {
  readonly tool?: string | null;
  readonly isWrite?: boolean;
  readonly at?: string | number;
}

export interface InteractionDenialRecordResult {
  readonly tripped: boolean;
  readonly limitKind?: InteractionBreakerLimitKind;
  readonly consecutiveDenied: number;
  readonly totalDenied: number;
  readonly writeDenied: number;
  readonly safeTool: string;
  readonly deniedAt: string;
  readonly summary: InteractionSummary;
}

function normalizeThreshold(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(0, Math.floor(raw));
}

/**
 * 清洗交互审批工具名/方法名为单行安全短标识（<= 80 字符）：
 * 严禁保留换行、控制字符或原始参数载荷。
 */
export function sanitizeInteractionToolLabel(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'unknown';
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f\r\n]+/g, ' ')
    .replace(/[^A-Za-z0-9._:/-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (cleaned.length === 0) return 'unknown';
  return cleaned.length <= MAX_INTERACTION_TOOL_LABEL_CHARS
    ? cleaned
    : cleaned.slice(0, MAX_INTERACTION_TOOL_LABEL_CHARS);
}

function resolveIsoTimestamp(at: string | number | undefined, now: () => number): string {
  if (typeof at === 'string') {
    const trimmed = at.trim();
    if (trimmed.length > 0 && trimmed.length <= 64 && !/[\x00-\x1f\x7f\r\n]/.test(trimmed)) {
      return trimmed;
    }
  }
  const ms = typeof at === 'number' && Number.isFinite(at) ? at : now();
  return new Date(ms).toISOString();
}

/** 按白名单校验并清洗 InteractionSummary，绝不透传未知或原始参数字段。 */
export function sanitizeInteractionSummary(raw: unknown): InteractionSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Readonly<Record<string, unknown>>;
  const consecutiveDenied =
    typeof rec['consecutiveDenied'] === 'number' &&
    Number.isSafeInteger(rec['consecutiveDenied']) &&
    rec['consecutiveDenied'] >= 0
      ? rec['consecutiveDenied']
      : undefined;
  const totalDenied =
    typeof rec['totalDenied'] === 'number' &&
    Number.isSafeInteger(rec['totalDenied']) &&
    rec['totalDenied'] >= 0
      ? rec['totalDenied']
      : undefined;
  if (consecutiveDenied === undefined || totalDenied === undefined) return undefined;

  const writeDenied =
    typeof rec['writeDenied'] === 'number' &&
    Number.isSafeInteger(rec['writeDenied']) &&
    rec['writeDenied'] >= 0
      ? rec['writeDenied']
      : undefined;
  const lastDeniedTool =
    typeof rec['lastDeniedTool'] === 'string' && rec['lastDeniedTool'].trim().length > 0
      ? sanitizeInteractionToolLabel(rec['lastDeniedTool'])
      : undefined;
  const lastDeniedAt =
    typeof rec['lastDeniedAt'] === 'string' &&
    rec['lastDeniedAt'].trim().length > 0 &&
    rec['lastDeniedAt'].trim().length <= 64 &&
    !/[\x00-\x1f\x7f\r\n]/.test(rec['lastDeniedAt'])
      ? rec['lastDeniedAt'].trim()
      : undefined;
  const tripped = rec['tripped'] === true ? true : undefined;

  return {
    consecutiveDenied,
    totalDenied,
    ...(writeDenied !== undefined ? { writeDenied } : {}),
    ...(lastDeniedTool !== undefined ? { lastDeniedTool } : {}),
    ...(lastDeniedAt !== undefined ? { lastDeniedAt } : {}),
    ...(tripped !== undefined ? { tripped } : {}),
  };
}

/**
 * 三驱动共享交互拒收双阈值状态机：
 * - 连续上限默认 5（第 6 次触发熔断）；
 * - 累计上限默认 15（第 16 次触发熔断，累计计数与写类拒收计数永不清零）；
 * - 仅允许在明确可识别的工具/命令执行成功时清零 consecutiveDenied；
 * - 一旦触发熔断（tripped = true），后续不可解除熔断状态。
 */
export class InteractionBreaker {
  readonly #maxConsecutive: number;
  readonly #maxTotal: number;
  readonly #now: () => number;

  #consecutiveDenied = 0;
  #totalDenied = 0;
  #writeDenied = 0;
  #lastDeniedTool: string | undefined;
  #lastDeniedAt: string | undefined;
  #tripped = false;
  #limitKind: InteractionBreakerLimitKind | null = null;

  constructor(options: InteractionBreakerOptions = {}) {
    this.#maxConsecutive = normalizeThreshold(
      options.maxConsecutive,
      DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
    );
    this.#maxTotal = normalizeThreshold(
      options.maxTotal,
      DEFAULT_MAX_TOTAL_INTERACTION_DENIALS,
    );
    this.#now = options.now ?? (() => Date.now());
  }

  get maxConsecutive(): number {
    return this.#maxConsecutive;
  }

  get maxTotal(): number {
    return this.#maxTotal;
  }

  get consecutiveDenied(): number {
    return this.#consecutiveDenied;
  }

  get totalDenied(): number {
    return this.#totalDenied;
  }

  get writeDenied(): number {
    return this.#writeDenied;
  }

  get lastDeniedTool(): string | undefined {
    return this.#lastDeniedTool;
  }

  get lastDeniedAt(): string | undefined {
    return this.#lastDeniedAt;
  }

  get tripped(): boolean {
    return this.#tripped;
  }

  get limitKind(): InteractionBreakerLimitKind | null {
    return this.#limitKind;
  }

  /** 是否已记录过拒收或已触发熔断（用于决定是否在终态 result.interaction 落盘）。 */
  hasActivity(): boolean {
    return this.#totalDenied > 0 || this.#tripped;
  }

  /**
   * 同步记录一次交互拒收并判定是否触达连续/累计双阈值上限。
   * 当连续计数已达 maxConsecutive 或累计计数已达 maxTotal 时，本次拒收即触发熔断。
   */
  recordDenial(input: RecordInteractionDenialInput = {}): InteractionDenialRecordResult {
    const safeTool = sanitizeInteractionToolLabel(input.tool);
    const deniedAt = resolveIsoTimestamp(input.at, this.#now);
    const isWrite = input.isWrite === true;

    const consecutiveExceeded = this.#consecutiveDenied >= this.#maxConsecutive;
    const totalExceeded = this.#totalDenied >= this.#maxTotal;

    this.#consecutiveDenied += 1;
    this.#totalDenied += 1;
    if (isWrite) {
      this.#writeDenied += 1;
    }
    this.#lastDeniedTool = safeTool;
    this.#lastDeniedAt = deniedAt;

    if (consecutiveExceeded || totalExceeded) {
      if (!this.#tripped) {
        this.#tripped = true;
        this.#limitKind = consecutiveExceeded ? 'consecutive' : 'total';
      }
    }

    return {
      tripped: this.#tripped,
      ...(this.#limitKind !== null ? { limitKind: this.#limitKind } : {}),
      consecutiveDenied: this.#consecutiveDenied,
      totalDenied: this.#totalDenied,
      writeDenied: this.#writeDenied,
      safeTool,
      deniedAt,
      summary: this.snapshot(),
    };
  }

  /**
   * 仅当发生「可识别且明确成功的工具/命令执行」时调用，清零连续拒收计数：
   * - 严禁由纯正文、思考块、无状态完成帧或流式 delta 调用；
   * - 永不清零 totalDenied / writeDenied，已熔断后不再清零。
   */
  resetConsecutiveOnToolSuccess(): void {
    if (this.#tripped) return;
    this.#consecutiveDenied = 0;
  }

  /** 输出只读 InteractionSummary 快照。 */
  snapshot(): InteractionSummary {
    return Object.freeze({
      consecutiveDenied: this.#consecutiveDenied,
      totalDenied: this.#totalDenied,
      writeDenied: this.#writeDenied,
      ...(this.#lastDeniedTool !== undefined ? { lastDeniedTool: this.#lastDeniedTool } : {}),
      ...(this.#lastDeniedAt !== undefined ? { lastDeniedAt: this.#lastDeniedAt } : {}),
      ...(this.#tripped ? { tripped: true } : {}),
    });
  }
}

export function createInteractionBreaker(
  options: InteractionBreakerOptions = {},
): InteractionBreaker {
  return new InteractionBreaker(options);
}
