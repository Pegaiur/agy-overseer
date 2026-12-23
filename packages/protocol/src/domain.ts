// packages/protocol/src/domain.ts — 核心领域类型、白名单 ExitFact 与 ExitEnvelope（零 node:*、零 DOM）

import {
  normalizeSuggestedActions,
  type SuggestedAction,
} from './errors.ts';
import type { EphemeralTriState } from './ui.ts';

export const CASE_TEMPLATES = Object.freeze([
  'single',
  'consult',
  'review_loop',
  'salon',
] as const);
export type CaseTemplate = (typeof CASE_TEMPLATES)[number];

export const CASE_STATES = Object.freeze(['running', 'waiting', 'closed'] as const);
export type CaseState = (typeof CASE_STATES)[number];

export const ACTIVE_RUN_STATUSES = Object.freeze([
  'starting',
  'running',
  'stopping',
] as const);
export type ActiveRunStatus = (typeof ACTIVE_RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES = Object.freeze([
  'completed',
  'blocked',
  'failed',
  'cancelled',
  'unknown',
] as const);
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

export const RUN_STATUSES = Object.freeze([
  ...ACTIVE_RUN_STATUSES,
  ...TERMINAL_RUN_STATUSES,
] as const);
export type RunStatus = ActiveRunStatus | TerminalRunStatus;

const ACTIVE_RUN_SET: ReadonlySet<string> = new Set(ACTIVE_RUN_STATUSES);
const TERMINAL_RUN_SET: ReadonlySet<string> = new Set(TERMINAL_RUN_STATUSES);

export function isActiveRunStatus(status: string): status is ActiveRunStatus {
  return ACTIVE_RUN_SET.has(status);
}

export function isTerminalRunStatus(status: string): status is TerminalRunStatus {
  return TERMINAL_RUN_SET.has(status);
}

export const SEND_STATES = Object.freeze(['none', 'sending', 'bound'] as const);
export type SendState = (typeof SEND_STATES)[number];

/** 7 类规范帖类型（与 SQLite posts 表 CHECK 严格对齐）。 */
export const POST_KINDS = Object.freeze([
  'control',
  'brief',
  'delivery',
  'question',
  'reply',
  'note',
  'gather',
] as const);
export type PostKind = (typeof POST_KINDS)[number];

export type RunAccess = 'read' | 'write';

export type WorkspaceGitState = 'git' | 'non_git' | 'unknown';

export type WorkspaceKind = 'direct' | 'worktree';

export interface WorkspaceProbeResult {
  readonly cwd: string;
  readonly checkoutRoot: string;
  readonly checkoutKey: string;
  readonly repoKey: string;
  readonly cwdRel: string;
  readonly gitState: WorkspaceGitState;
  readonly gitProbeAnchor?: string;
}

export interface CaseMemberSpec {
  readonly id: string;
  readonly role: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly inlinePeer: boolean;
  readonly workerId?: string;
}

export interface TurnContext {
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly role: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly brief: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly cwdRel?: string;
  readonly triggerPostId?: number;
  readonly refPostId?: number;
}

export const EXIT_CLASSES = Object.freeze([
  'converged',
  'needs_ruling',
  'fault',
  'interrupted',
] as const);
export type ExitClass = (typeof EXIT_CLASSES)[number];

export const EXIT_FACT_ALLOWED_KEYS = Object.freeze([
  'v',
  'exitClass',
  'reason',
  'triggerRunId',
  'unresolvedRunIds',
  'action',
  'outcome',
  'stoppedDuringSettlement',
] as const);

/** ExitFact 允许投影的结构化协议动作枚举（严禁任意原始文本落盘）。 */
export const EXIT_FACT_ACTIONS = Object.freeze([
  'complete',
  'ask_human',
  'approve',
  'changes_requested',
  'ask_peer',
  'continue',
] as const);
export type ExitFactAction = (typeof EXIT_FACT_ACTIONS)[number];

/** ExitFact 允许投影的结构化协议结果枚举（严禁路径/正文落盘）。 */
export const EXIT_FACT_OUTCOMES = Object.freeze([
  'changed',
  'no_change',
] as const);
export type ExitFactOutcome = (typeof EXIT_FACT_OUTCOMES)[number];

const EXIT_FACT_ACTION_SET: ReadonlySet<string> = new Set(EXIT_FACT_ACTIONS);
const EXIT_FACT_OUTCOME_SET: ReadonlySet<string> = new Set(EXIT_FACT_OUTCOMES);

export function isExitFactAction(value: unknown): value is ExitFactAction {
  return typeof value === 'string' && EXIT_FACT_ACTION_SET.has(value);
}

export function isExitFactOutcome(value: unknown): value is ExitFactOutcome {
  return typeof value === 'string' && EXIT_FACT_OUTCOME_SET.has(value);
}

/**
 * 持久化至控制帖的最小结构化退出事实（严格白名单键，严禁正文、路径、预览、提问文本）。
 */
export interface ExitFact {
  readonly v: 1;
  readonly exitClass: ExitClass;
  readonly reason: string;
  readonly triggerRunId?: string;
  readonly unresolvedRunIds?: readonly string[];
  readonly action?: ExitFactAction;
  readonly outcome?: ExitFactOutcome;
  readonly stoppedDuringSettlement?: boolean;
}

/** 面向只读查询投影的 4 类结构化退出信封（含 <=3 去重 suggestedActions）。 */
export interface ExitEnvelope {
  readonly exitClass: ExitClass;
  readonly reason: string;
  readonly suggestedActions: readonly SuggestedAction[];
  readonly triggerRunId?: string;
  readonly unresolvedRunIds?: readonly string[];
}

function dedupeIds(ids: readonly string[] | undefined): readonly string[] | undefined {
  if (!ids || ids.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length > 0 ? out : undefined;
}

/** 严格按最小白名单键与结构化枚举构造 ExitFact，自动剥离正文、路径、预览、问题及未验证动作文本。 */
export function buildExitFact(input: {
  readonly exitClass: ExitClass;
  readonly reason: string;
  readonly triggerRunId?: string;
  readonly unresolvedRunIds?: readonly string[];
  readonly action?: string;
  readonly outcome?: string;
  readonly stoppedDuringSettlement?: boolean;
}): ExitFact {
  const fact: {
    v: 1;
    exitClass: ExitClass;
    reason: string;
    triggerRunId?: string;
    unresolvedRunIds?: readonly string[];
    action?: ExitFactAction;
    outcome?: ExitFactOutcome;
    stoppedDuringSettlement?: boolean;
  } = {
    v: 1,
    exitClass: input.exitClass,
    reason: input.reason,
  };

  if (typeof input.triggerRunId === 'string' && input.triggerRunId.length > 0) {
    fact.triggerRunId = input.triggerRunId;
  }
  const unresolved = dedupeIds(input.unresolvedRunIds);
  if (unresolved) {
    fact.unresolvedRunIds = unresolved;
  }
  // 凡 invalid_action 或非白名单枚举值，严格剥离原始 action/outcome 文本
  if (input.reason !== 'invalid_action') {
    if (isExitFactAction(input.action)) {
      fact.action = input.action;
    }
    if (isExitFactOutcome(input.outcome)) {
      fact.outcome = input.outcome;
    }
  }
  if (input.stoppedDuringSettlement === true) {
    fact.stoppedDuringSettlement = true;
  }

  return fact;
}

export function isExitClass(value: unknown): value is ExitClass {
  return typeof value === 'string' && (EXIT_CLASSES as readonly string[]).includes(value);
}

/** 从持久化 JSON 中安全白名单还原 ExitFact，非法返回 null。 */
export function parseExitFact(raw: unknown): ExitFact | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!isExitClass(obj['exitClass']) || typeof obj['reason'] !== 'string' || obj['reason'].length === 0) {
    return null;
  }
  const unresolvedRaw = Array.isArray(obj['unresolvedRunIds'])
    ? obj['unresolvedRunIds'].filter((item): item is string => typeof item === 'string')
    : undefined;
  return buildExitFact({
    exitClass: obj['exitClass'],
    reason: obj['reason'],
    triggerRunId: typeof obj['triggerRunId'] === 'string' ? obj['triggerRunId'] : undefined,
    unresolvedRunIds: unresolvedRaw,
    action: typeof obj['action'] === 'string' ? obj['action'] : undefined,
    outcome: typeof obj['outcome'] === 'string' ? obj['outcome'] : undefined,
    stoppedDuringSettlement: obj['stoppedDuringSettlement'] === true,
  });
}

export function defaultSuggestedActionsForExit(
  exitClass: ExitClass,
  unresolvedRunIds?: readonly string[],
): readonly SuggestedAction[] {
  const hasUnresolved = Boolean(unresolvedRunIds && unresolvedRunIds.length > 0);
  switch (exitClass) {
    case 'converged':
      return ['query_detail'];
    case 'needs_ruling':
      return hasUnresolved ? ['query_detail', 'release', 'resume'] : ['query_detail', 'resume', 'close'];
    case 'fault':
      return hasUnresolved ? ['query_detail', 'release', 'close'] : ['query_detail', 'retry', 'close'];
    case 'interrupted':
      return hasUnresolved ? ['query_detail', 'release', 'resume'] : ['query_detail', 'resume', 'close'];
  }
}

export function buildExitEnvelope(
  fact: ExitFact,
  overrideActions?: readonly string[],
): ExitEnvelope {
  const suggestedActions = normalizeSuggestedActions(
    overrideActions ?? defaultSuggestedActionsForExit(fact.exitClass, fact.unresolvedRunIds),
  );
  const envelope: {
    exitClass: ExitClass;
    reason: string;
    suggestedActions: readonly SuggestedAction[];
    triggerRunId?: string;
    unresolvedRunIds?: readonly string[];
  } = {
    exitClass: fact.exitClass,
    reason: fact.reason,
    suggestedActions,
  };
  if (fact.triggerRunId !== undefined) {
    envelope.triggerRunId = fact.triggerRunId;
  }
  if (fact.unresolvedRunIds !== undefined && fact.unresolvedRunIds.length > 0) {
    envelope.unresolvedRunIds = fact.unresolvedRunIds;
  }
  return envelope;
}

export type StopResidualRisk =
  | 'kill_timeout'
  | 'process_still_alive'
  | 'pipe_open_after_exit'
  | 'kill_failed'
  | 'descendants_unverified';

/** 精确 6 键进程树停稳证据（无证据填 null；未启动进程允许 exitSeen/closeSeen 为 null）。 */
export interface StopEvidence {
  readonly protocolStop: boolean | null;
  readonly forced: boolean;
  readonly killExit: number | null;
  readonly exitSeen: boolean | null;
  readonly closeSeen: boolean | null;
  readonly residualRisk: StopResidualRisk | null;
}

export type PendingWake =
  | {
      readonly key: string;
      readonly scope: 'run';
      readonly runId: string;
      readonly status: 'unknown';
      readonly reason: string;
      readonly createdAt: string;
    }
  | {
      readonly key: string;
      readonly scope: 'segment';
      readonly waitId: string;
      readonly caseId: string;
      readonly segment: number;
      readonly status: 'awaiting_human';
      readonly reason: string;
      readonly createdAt: string;
    };

export interface DoneSignalPayload {
  readonly v: 1;
  readonly runId: string;
  readonly status: string;
  readonly endedAt: string;
}
