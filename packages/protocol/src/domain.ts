// packages/protocol/src/domain.ts — 核心领域类型与运行/停稳契约（零 node:*、零 DOM）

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

export function isExitClass(value: unknown): value is ExitClass {
  return typeof value === 'string' && (EXIT_CLASSES as readonly string[]).includes(value);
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
