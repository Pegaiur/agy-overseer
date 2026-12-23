// packages/protocol/src/turn-context.ts — 封闭 TurnContext 键集、继承校验与逻辑返工周期统计（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type { CaseTemplate } from './domain.ts';

export const TURN_STAGES = Object.freeze([
  'single',
  'consult',
  'implement',
  'review',
  'rework',
  'salon_blind',
  'salon_turn',
] as const);
export type TurnStage = (typeof TURN_STAGES)[number];

export const TURN_VIAS = Object.freeze(['ask_reply', 'ask_return', 'handover'] as const);
export type TurnVia = (typeof TURN_VIAS)[number];

export const TURN_CONTEXT_ALLOWED_KEYS = Object.freeze([
  'stage',
  'via',
  'originRunId',
  'deliveryPostId',
  'solicitPostId',
  'broadcastPostId',
  'cycle',
  'round',
] as const);

const TURN_STAGE_SET: ReadonlySet<string> = new Set(TURN_STAGES);
const TURN_VIA_SET: ReadonlySet<string> = new Set(TURN_VIAS);
const TURN_CONTEXT_KEY_SET: ReadonlySet<string> = new Set(TURN_CONTEXT_ALLOWED_KEYS);

/** 封闭 8 键协议回合上下文（业务 stage 与传输 via 独立正交）。 */
export interface ProtocolTurnContext {
  readonly stage: TurnStage;
  readonly via?: TurnVia;
  readonly originRunId?: string;
  readonly deliveryPostId?: number;
  readonly solicitPostId?: number;
  readonly broadcastPostId?: number;
  readonly cycle?: number;
  readonly round?: number;
}

export function isTurnStage(value: unknown): value is TurnStage {
  return typeof value === 'string' && TURN_STAGE_SET.has(value);
}

export function isTurnVia(value: unknown): value is TurnVia {
  return typeof value === 'string' && TURN_VIA_SET.has(value);
}

function assertPositiveSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `TurnContext.${field} 必须为正安全整数（禁止 0 或占位哨兵），当前为 ${String(value)}。`,
      { reason: 'invalid_turn_context', details: { field } },
    );
  }
  return value;
}

function assertNonNegativeSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `TurnContext.${field} 必须为非负安全整数，当前为 ${String(value)}。`,
      { reason: 'invalid_turn_context', details: { field } },
    );
  }
  return value;
}

/** 严格按封闭 8 键校验并归一化 ProtocolTurnContext。 */
export function normalizeTurnContext(raw: unknown): ProtocolTurnContext {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'turnContext 必须为对象。', {
      reason: 'invalid_turn_context',
    });
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!TURN_CONTEXT_KEY_SET.has(key)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `turnContext 含未授权字段：${key}`,
        { reason: 'invalid_turn_context', details: { field: key } },
      );
    }
  }

  if (!isTurnStage(obj['stage'])) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `turnContext.stage 必填且须为合法枚举，当前为 ${String(obj['stage'])}。`,
      { reason: 'invalid_turn_context', details: { field: 'stage' } },
    );
  }

  const out: {
    stage: TurnStage;
    via?: TurnVia;
    originRunId?: string;
    deliveryPostId?: number;
    solicitPostId?: number;
    broadcastPostId?: number;
    cycle?: number;
    round?: number;
  } = { stage: obj['stage'] };

  if (obj['via'] !== undefined) {
    if (!isTurnVia(obj['via'])) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `turnContext.via 非法：${String(obj['via'])}`,
        { reason: 'invalid_turn_context', details: { field: 'via' } },
      );
    }
    out.via = obj['via'];
  }

  if (obj['originRunId'] !== undefined) {
    if (typeof obj['originRunId'] !== 'string' || obj['originRunId'].trim().length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'turnContext.originRunId 必须为非空字符串。', {
        reason: 'invalid_turn_context',
        details: { field: 'originRunId' },
      });
    }
    out.originRunId = obj['originRunId'].trim();
  }

  if (obj['deliveryPostId'] !== undefined) {
    out.deliveryPostId = assertPositiveSafeInt(obj['deliveryPostId'], 'deliveryPostId');
  }
  if (obj['solicitPostId'] !== undefined) {
    out.solicitPostId = assertPositiveSafeInt(obj['solicitPostId'], 'solicitPostId');
  }
  if (obj['broadcastPostId'] !== undefined) {
    out.broadcastPostId = assertPositiveSafeInt(obj['broadcastPostId'], 'broadcastPostId');
  }
  if (obj['cycle'] !== undefined) {
    out.cycle = assertNonNegativeSafeInt(obj['cycle'], 'cycle');
  }
  if (obj['round'] !== undefined) {
    out.round = assertPositiveSafeInt(obj['round'], 'round');
  }

  return out;
}

/**
 * 传输途径上下文继承校验：
 * - ask_return / handover 必须严格继承父 (stage, cycle)（含父无 cycle 情况）；任何显式冲突覆盖报 INVALID_INPUT；
 * - ask_reply 不强制继承父 stage/cycle。
 */
export function inheritTurnContext(
  parent: ProtocolTurnContext,
  next: Partial<ProtocolTurnContext> & { readonly via: TurnVia },
): ProtocolTurnContext {
  const normalizedParent = normalizeTurnContext(parent);

  if (next.via === 'ask_return' || next.via === 'handover') {
    if (next.stage !== undefined && next.stage !== normalizedParent.stage) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `${next.via} 必须严格继承父 stage=${normalizedParent.stage}，禁止覆盖为 ${next.stage}。`,
        { reason: 'turn_context_inheritance_conflict', details: { via: next.via, field: 'stage' } },
      );
    }
    const parentHasCycle = normalizedParent.cycle !== undefined;
    const nextHasCycle = Object.prototype.hasOwnProperty.call(next, 'cycle') && next.cycle !== undefined;
    if (nextHasCycle && (!parentHasCycle || next.cycle !== normalizedParent.cycle)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `${next.via} 必须严格继承父 cycle=${String(normalizedParent.cycle)}，禁止覆盖为 ${String(next.cycle)}。`,
        { reason: 'turn_context_inheritance_conflict', details: { via: next.via, field: 'cycle' } },
      );
    }

    return normalizeTurnContext({
      ...next,
      stage: normalizedParent.stage,
      ...(parentHasCycle ? { cycle: normalizedParent.cycle } : {}),
      ...(next.round === undefined && normalizedParent.round !== undefined
        ? { round: normalizedParent.round }
        : {}),
      ...(next.deliveryPostId === undefined && normalizedParent.deliveryPostId !== undefined
        ? { deliveryPostId: normalizedParent.deliveryPostId }
        : {}),
      ...(next.solicitPostId === undefined && normalizedParent.solicitPostId !== undefined
        ? { solicitPostId: normalizedParent.solicitPostId }
        : {}),
      ...(next.broadcastPostId === undefined && normalizedParent.broadcastPostId !== undefined
        ? { broadcastPostId: normalizedParent.broadcastPostId }
        : {}),
    });
  }

  // ask_reply 不强制继承父 (stage, cycle)
  return normalizeTurnContext({
    stage: next.stage ?? normalizedParent.stage,
    ...next,
  });
}

/** 仅在历史数据缺失 turnContext 时依据 phase / template / purpose 推导。 */
export function inferLegacyTurnContext(input: {
  readonly turnContext?: unknown;
  readonly phase?: string | null;
  readonly template?: CaseTemplate;
  readonly purpose?: string | null;
}): ProtocolTurnContext {
  if (input.turnContext && typeof input.turnContext === 'object') {
    return normalizeTurnContext(input.turnContext);
  }
  const phase = typeof input.phase === 'string' ? input.phase.trim() : '';
  if (isTurnStage(phase)) {
    return { stage: phase };
  }
  if (phase === 'ask_reply' || phase === 'ask_return' || phase === 'handover') {
    const baseStage: TurnStage =
      input.template === 'consult'
        ? 'consult'
        : input.template === 'salon'
          ? 'salon_turn'
          : input.template === 'review_loop'
            ? input.purpose === 'review'
              ? 'review'
              : 'implement'
            : 'single';
    return { stage: baseStage, via: phase };
  }
  switch (input.template) {
    case 'consult':
      return { stage: 'consult' };
    case 'salon':
      return { stage: 'salon_turn' };
    case 'review_loop':
      if (input.purpose === 'review') return { stage: 'review' };
      if (input.purpose === 'rework') return { stage: 'rework' };
      return { stage: 'implement' };
    default:
      return { stage: 'single' };
  }
}

export interface ReworkCycleRunSample {
  readonly turnContext?: Partial<ProtocolTurnContext> | null;
  readonly phase?: string | null;
  readonly purpose?: string | null;
  readonly status?: string | null;
}

export interface ReworkCycleStats {
  readonly reworksUsed: number;
  readonly distinctCycles: readonly number[];
  readonly legacyMissingCycleCount: number;
  readonly maxValidCycle: number;
  readonly nextCycle: number;
}

/**
 * 跨 segment 逻辑返工周期统计：
 * - reworksUsed = 去重后的正整数 rework cycle 数 + 无有效 cycle 的历史 rework Run 数；
 * - nextCycle = Math.max(maxValidCycle, legacyMissingCycleCount) + 1；
 * - 同周期的 ask_return / handover / 重试共用同一 cycle，绝不重复消耗 maxReworks；
 * - ask_reply 不计入返工次数。
 */
export function computeReworkCycleStats(
  runs: readonly ReworkCycleRunSample[],
): ReworkCycleStats {
  const validCycles = new Set<number>();
  let legacyMissingCycleCount = 0;

  for (const run of runs) {
    const tc = run.turnContext;
    if (tc?.via === 'ask_reply') continue;

    const isReworkStage =
      tc?.stage === 'rework' ||
      (!tc?.stage && (run.phase === 'rework' || run.purpose === 'rework'));
    if (!isReworkStage) continue;

    const cycle = tc?.cycle;
    if (typeof cycle === 'number' && Number.isSafeInteger(cycle) && cycle >= 1) {
      validCycles.add(cycle);
    } else {
      legacyMissingCycleCount += 1;
    }
  }

  const distinctCycles = [...validCycles].sort((a, b) => a - b);
  const maxValidCycle = distinctCycles.length > 0 ? distinctCycles[distinctCycles.length - 1]! : 0;
  const reworksUsed = distinctCycles.length + legacyMissingCycleCount;
  const nextCycle = Math.max(maxValidCycle, legacyMissingCycleCount) + 1;

  return {
    reworksUsed,
    distinctCycles,
    legacyMissingCycleCount,
    maxValidCycle,
    nextCycle,
  };
}
