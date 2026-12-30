// packages/protocol/src/exit-boundary.ts — 规范 ProtocolExitFact / ProtocolExitEnvelope 与精确 suggestedActions 表（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import { isExitClass, type CaseState, type ExitClass } from './domain.ts';
import {
  CONVERGED_EXIT_REASON_SET,
  FAULT_EXIT_REASON_SET,
  INTERRUPTED_EXIT_REASON_SET,
} from './reasons.ts';
import { isTurnStage, type TurnStage } from './turn-context.ts';

export const PROTOCOL_EXIT_FACT_KEYS = Object.freeze(['class', 'reason', 'anchor'] as const);

export const PROTOCOL_EXIT_ANCHOR_KEYS = Object.freeze([
  'stage',
  'cycle',
  'sourceRunId',
  'deliveryPostId',
  'solicitPostId',
  'broadcastPostId',
  'questionPostIds',
  'askerMemberIds',
] as const);

export const PROTOCOL_SUGGESTED_ACTIONS = Object.freeze([
  'release',
  'close',
  'step',
  'step:retry',
  'step:rework',
  'step:review',
  'step:publish',
] as const);
export type ProtocolSuggestedAction = (typeof PROTOCOL_SUGGESTED_ACTIONS)[number];

const PROTOCOL_SUGGESTED_SET: ReadonlySet<string> = new Set(PROTOCOL_SUGGESTED_ACTIONS);

const LEGACY_PROTOCOL_ACTION_MAP: Readonly<Record<string, ProtocolSuggestedAction>> = Object.freeze({
  resume: 'step',
  'resume:retry': 'step:retry',
  'resume:rework': 'step:rework',
  'resume:review': 'step:review',
  'resume:publish': 'step:publish',
  retry: 'step',
});

/** 规范 ExitFact 锚点（仅允许 8 个结构化键，仅 stage 必填，绝不含 round/via/正文/路径）。 */
export interface ProtocolExitAnchor {
  readonly stage: TurnStage;
  readonly cycle?: number;
  readonly sourceRunId?: string;
  readonly deliveryPostId?: number;
  readonly solicitPostId?: number;
  readonly broadcastPostId?: number;
  readonly questionPostIds?: readonly number[];
  readonly askerMemberIds?: readonly string[];
}

/** 规范 ExitFact（顶层仅允许 class / reason / anchor）。 */
export interface ProtocolExitFact {
  readonly class: ExitClass;
  readonly reason: string;
  readonly anchor: ProtocolExitAnchor;
}

/** 规范 ExitEnvelope（读侧投影）。 */
export interface ProtocolExitEnvelope extends ProtocolExitFact {
  readonly segment: number;
  readonly revision: number;
  readonly activeRunCount: number;
  readonly unresolvedRunIds: readonly string[];
  readonly suggestedActions: readonly ProtocolSuggestedAction[];
}

/** wait 精简退出投影（仅保留 class / reason / anchor / suggestedActions）。 */
export interface WaitCompactProtocolExit {
  readonly class: ExitClass;
  readonly reason: string;
  readonly anchor: ProtocolExitAnchor;
  readonly suggestedActions: readonly ProtocolSuggestedAction[];
}

function dedupePositiveInts(values: readonly number[] | undefined): readonly number[] | undefined {
  if (!values || values.length === 0) return undefined;
  const out: number[] = [];
  const seen = new Set<number>();
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out.length > 0 ? Object.freeze(out) : undefined;
}

function dedupeStrings(values: readonly string[] | undefined): readonly string[] | undefined {
  if (!values || values.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string' || v.trim().length === 0) continue;
    const trimmed = v.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? Object.freeze(out) : undefined;
}

/** 校验并归一化退出原因令牌（1–128 字符，无空白与控制字符）。 */
export function normalizeExitReasonToken(raw: string, fallback = 'paused'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 128 || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * 严格白名单构造 ProtocolExitFact：
 * 顶层仅保留 class / reason / anchor；anchor 仅保留 8 白名单键；
 * 严格剥离 round / via / 正文 / 预览 / 路径 / 计数 / 建议动作。
 */
export function buildProtocolExitFact(input: {
  readonly class: ExitClass;
  readonly reason: string;
  readonly anchor: ProtocolExitAnchor;
}): ProtocolExitFact {
  if (!isExitClass(input.class)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法 ExitClass：${String(input.class)}`);
  }
  const reason = input.reason;
  if (
    typeof reason !== 'string' ||
    reason.length < 1 ||
    reason.length > 128 ||
    /[\s\x00-\x1f\x7f]/.test(reason)
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `ExitFact.reason 必须为 1–128 字符的非空无空白令牌：${String(reason)}`,
      { reason: 'invalid_exit_reason' },
    );
  }
  if (!input.anchor || !isTurnStage(input.anchor.stage)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ExitFact.anchor.stage 必须为合法阶段。', {
      reason: 'invalid_exit_anchor',
    });
  }

  const a = input.anchor;
  const anchor: {
    stage: TurnStage;
    cycle?: number;
    sourceRunId?: string;
    deliveryPostId?: number;
    solicitPostId?: number;
    broadcastPostId?: number;
    questionPostIds?: readonly number[];
    askerMemberIds?: readonly string[];
  } = { stage: a.stage };

  if (typeof a.cycle === 'number' && Number.isSafeInteger(a.cycle) && a.cycle >= 0) {
    anchor.cycle = a.cycle;
  }
  if (typeof a.sourceRunId === 'string' && a.sourceRunId.trim().length > 0) {
    anchor.sourceRunId = a.sourceRunId.trim();
  }
  if (typeof a.deliveryPostId === 'number' && Number.isSafeInteger(a.deliveryPostId) && a.deliveryPostId >= 1) {
    anchor.deliveryPostId = a.deliveryPostId;
  }
  if (typeof a.solicitPostId === 'number' && Number.isSafeInteger(a.solicitPostId) && a.solicitPostId >= 1) {
    anchor.solicitPostId = a.solicitPostId;
  }
  if (typeof a.broadcastPostId === 'number' && Number.isSafeInteger(a.broadcastPostId) && a.broadcastPostId >= 1) {
    anchor.broadcastPostId = a.broadcastPostId;
  }
  const qIds = dedupePositiveInts(a.questionPostIds);
  if (qIds) anchor.questionPostIds = qIds;
  const askers = dedupeStrings(a.askerMemberIds);
  if (askers) anchor.askerMemberIds = askers;

  return {
    class: input.class,
    reason,
    anchor,
  };
}

/** 安全从持久化 JSON 还原规范 ProtocolExitFact（同时剥离一切非白名单键）。 */
export function parseProtocolExitFact(raw: unknown): ProtocolExitFact | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isExitClass(obj['class']) || typeof obj['reason'] !== 'string') return null;
  const anchorRaw = obj['anchor'];
  if (!anchorRaw || typeof anchorRaw !== 'object' || Array.isArray(anchorRaw)) return null;
  const a = anchorRaw as Record<string, unknown>;
  if (!isTurnStage(a['stage'])) return null;
  try {
    return buildProtocolExitFact({
      class: obj['class'],
      reason: obj['reason'],
      anchor: {
        stage: a['stage'],
        cycle: typeof a['cycle'] === 'number' ? a['cycle'] : undefined,
        sourceRunId: typeof a['sourceRunId'] === 'string' ? a['sourceRunId'] : undefined,
        deliveryPostId: typeof a['deliveryPostId'] === 'number' ? a['deliveryPostId'] : undefined,
        solicitPostId: typeof a['solicitPostId'] === 'number' ? a['solicitPostId'] : undefined,
        broadcastPostId: typeof a['broadcastPostId'] === 'number' ? a['broadcastPostId'] : undefined,
        questionPostIds: Array.isArray(a['questionPostIds'])
          ? (a['questionPostIds'] as number[])
          : undefined,
        askerMemberIds: Array.isArray(a['askerMemberIds'])
          ? (a['askerMemberIds'] as string[])
          : undefined,
      },
    });
  } catch {
    return null;
  }
}

/** 根据原因令牌推导 ExitClass（由单源 reasons.ts 原因分类集合派生）。 */
export function classifyExitReason(reason: string, isClosed = false): ExitClass {
  if (isClosed && !INTERRUPTED_EXIT_REASON_SET.has(reason) && !reason.endsWith('_cancelled')) {
    return 'converged';
  }
  if (CONVERGED_EXIT_REASON_SET.has(reason)) return 'converged';
  if (INTERRUPTED_EXIT_REASON_SET.has(reason) || reason.endsWith('_cancelled')) return 'interrupted';
  if (
    FAULT_EXIT_REASON_SET.has(reason) ||
    reason.endsWith('_failed') ||
    reason.endsWith('_blocked') ||
    reason.endsWith('_unknown')
  ) {
    return 'fault';
  }
  return 'needs_ruling';
}

export function normalizeProtocolSuggestedActions(
  actions: readonly string[],
  hasUnresolvedUnknown: boolean,
): readonly ProtocolSuggestedAction[] {
  const combined = hasUnresolvedUnknown ? ['release', ...actions] : [...actions];
  const out: ProtocolSuggestedAction[] = [];
  const seen = new Set<string>();
  for (const item of combined) {
    if (out.length >= 3) break;
    const mapped = LEGACY_PROTOCOL_ACTION_MAP[item] ?? item;
    if (!PROTOCOL_SUGGESTED_SET.has(mapped) || seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(mapped as ProtocolSuggestedAction);
  }
  return Object.freeze(out);
}

/**
 * 精确建议动作表（按 caseState / class / reason，去重 <=3，有未释放 unknown 先插 release 再截断）：
 * - caseState === 'closed' -> 有未释放 unknown 时仅 release，否则 []
 * - converged / review_approved -> close, step:rework
 * - 其他 converged -> close, step
 * - fault / review_incomplete -> step, step:review, close
 * - 其他 fault / interrupted -> step, close
 * - needs_ruling / write_delivery_unverified -> step:retry, close
 * - needs_ruling / 返工争议、无变化、缺 outcome、返工完成、盲审或多人 ask_human -> step:rework, step:review, close
 * - needs_ruling / review_incomplete -> step, step:review, close
 * - needs_ruling / review_unverified -> step:review, close
 * - needs_ruling / invalid_action, action_parse_incomplete -> rework 阶段同返工争议, review 阶段同 review_unverified, 其余 step, close
 * - needs_ruling / blind_review_pending -> blindReadyToPublish 为 true 时 step:publish, close，否则 step, close
 * - 其余 -> step, close
 */
export function computeProtocolSuggestedActions(input: {
  readonly exit: ProtocolExitFact;
  readonly caseState?: CaseState;
  readonly unresolvedRunIds?: readonly string[];
  readonly blindReadyToPublish?: boolean;
  readonly isBlindOrMultiAskHuman?: boolean;
  readonly entityKind?: 'room' | 'worker' | 'legacy_v5';
}): readonly ProtocolSuggestedAction[] {
  const { exit } = input;
  const hasUnresolved = Boolean(
    input.unresolvedRunIds &&
      input.unresolvedRunIds.some((id) => typeof id === 'string' && id.trim().length > 0),
  );
  // V6 Worker 实例不支持房间专属 step / close 动作，仅在存在未释放 Run 时建议 release
  if (input.entityKind === 'worker') {
    return hasUnresolved ? Object.freeze(['release'] as const) : Object.freeze([] as const);
  }
  if (input.caseState === 'closed') {
    return hasUnresolved ? Object.freeze(['release'] as const) : Object.freeze([] as const);
  }
  // 历史 V5 Case 仅支持只读、release 与 close（禁止 step），直接过滤掉房间 step 建议
  if (input.entityKind === 'legacy_v5') {
    return normalizeProtocolSuggestedActions(['close'], hasUnresolved);
  }
  let base: ProtocolSuggestedAction[];

  if (exit.class === 'converged') {
    base =
      exit.reason === 'review_approved'
        ? ['close', 'step:rework']
        : exit.reason === 'standby_ready'
          ? ['step', 'close']
          : ['close', 'step'];
  } else if (exit.class === 'fault' || exit.class === 'interrupted') {
    base =
      exit.class === 'fault' && exit.reason === 'review_incomplete'
        ? ['step', 'step:review', 'close']
        : ['step', 'close'];
  } else {
    // needs_ruling
    const r = exit.reason;
    const isReworkAmbiguity =
      r === 'rework_disputed' ||
      r === 'rework_no_change' ||
      r === 'rework_outcome_missing' ||
      r === 'rework_completed';
    const isMultiOrBlindAsk =
      r === 'ask_human' &&
      (input.isBlindOrMultiAskHuman === true ||
        exit.anchor.stage === 'review' ||
        exit.anchor.stage === 'salon_blind' ||
        (exit.anchor.questionPostIds !== undefined && exit.anchor.questionPostIds.length > 1) ||
        (exit.anchor.askerMemberIds !== undefined && exit.anchor.askerMemberIds.length > 1));

    if (r === 'write_delivery_unverified') {
      base = ['step:retry', 'close'];
    } else if (isReworkAmbiguity || isMultiOrBlindAsk) {
      base = ['step:rework', 'step:review', 'close'];
    } else if (r === 'review_incomplete') {
      base = ['step', 'step:review', 'close'];
    } else if (r === 'review_unverified') {
      base = ['step:review', 'close'];
    } else if (r === 'invalid_action' || r === 'action_parse_incomplete') {
      if (exit.anchor.stage === 'rework') {
        base = ['step:rework', 'step:review', 'close'];
      } else if (exit.anchor.stage === 'review') {
        base = ['step:review', 'close'];
      } else {
        base = ['step', 'close'];
      }
    } else if (r === 'blind_review_pending') {
      base = input.blindReadyToPublish === true ? ['step:publish', 'close'] : ['step', 'close'];
    } else {
      base = ['step', 'close'];
    }
  }

  return normalizeProtocolSuggestedActions(base, hasUnresolved);
}

/** 构造规范 ProtocolExitEnvelope。 */
export function buildProtocolExitEnvelope(input: {
  readonly fact: ProtocolExitFact;
  readonly caseState?: CaseState;
  readonly segment: number;
  readonly revision: number;
  readonly activeRunCount: number;
  readonly unresolvedRunIds?: readonly string[];
  readonly blindReadyToPublish?: boolean;
  readonly isBlindOrMultiAskHuman?: boolean;
  readonly entityKind?: 'room' | 'worker' | 'legacy_v5';
}): ProtocolExitEnvelope {
  const unresolvedRunIds = dedupeStrings(input.unresolvedRunIds) ?? Object.freeze([]);
  const suggestedActions = computeProtocolSuggestedActions({
    exit: input.fact,
    caseState: input.caseState,
    unresolvedRunIds,
    blindReadyToPublish: input.blindReadyToPublish,
    isBlindOrMultiAskHuman: input.isBlindOrMultiAskHuman,
    entityKind: input.entityKind,
  });

  return {
    class: input.fact.class,
    reason: input.fact.reason,
    anchor: input.fact.anchor,
    segment: input.segment,
    revision: input.revision,
    activeRunCount: input.activeRunCount,
    unresolvedRunIds,
    suggestedActions,
  };
}

/** 构造 wait 精简退出投影（仅保留 class / reason / anchor / suggestedActions）。 */
export function projectWaitCompactExit(envelope: ProtocolExitEnvelope): WaitCompactProtocolExit {
  return {
    class: envelope.class,
    reason: envelope.reason,
    anchor: envelope.anchor,
    suggestedActions: envelope.suggestedActions,
  };
}
