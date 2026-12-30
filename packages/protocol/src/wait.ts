// packages/protocol/src/wait.ts — 5 态 overseer_wait / overseer_submit_wait 类型与 waitId 严格解析（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type {
  ActiveRunSummary,
  ConfigDiagnosticsSnapshot,
  RunLiveness,
} from './driver-policy.ts';
import type { ExitClass } from './domain.ts';
import type { ExecutionSummary } from './execution-summary.ts';
import type { ProtocolExitAnchor, ProtocolSuggestedAction } from './exit-boundary.ts';
import type { ReviewOutcome, ReworkOutcome } from './ovsr-action.ts';
import type { V6RoomPolicy } from './v6-types.ts';

export const WAIT_STATES = Object.freeze([
  'pending',
  'settled',
  'standby',
  'superseded',
  'error',
] as const);

export type WaitState = (typeof WAIT_STATES)[number];

export type WaitMode = 'any' | 'all';

export type WaitTarget =
  | {
      readonly kind: 'run';
      readonly runId: string;
    }
  | {
      readonly kind: 'case';
      readonly caseId: string;
      readonly segment?: number;
      readonly waitId?: string;
    };

export interface WaitCompactExit {
  readonly class: ExitClass;
  readonly reason: string;
  readonly anchor?: string | ProtocolExitAnchor;
  readonly suggestedActions?: readonly ProtocolSuggestedAction[];
}

export interface SelectedReport {
  readonly kind: 'delivery' | 'reply';
  readonly memberId: string;
  readonly runId: string;
  readonly postId: number;
  readonly outcome?: ReviewOutcome | ReworkOutcome;
  readonly reportBytes?: number;
  readonly executionSummary?: ExecutionSummary;
}

export interface WaitItem {
  readonly ref: string;
  readonly kind: 'run' | 'case' | 'request';
  readonly state: WaitState;
  readonly runId?: string;
  readonly workerId?: string;
  readonly caseId?: string;
  readonly segment?: number;
  readonly currentSegment?: number;
  readonly waitId?: string;
  readonly revision?: number;
  readonly status?: string;
  readonly reason?: string;
  readonly summary?: string;
  readonly updatedAt?: string;
  readonly liveness?: RunLiveness;
  readonly activeRunCount?: number;
  readonly activeRuns?: readonly ActiveRunSummary[];
  readonly warnings?: readonly string[];
  readonly configDiagnostics?: ConfigDiagnosticsSnapshot;
  readonly exit?: WaitCompactExit;
  readonly selectedReports?: readonly SelectedReport[] | null;
  readonly executionSummary?: ExecutionSummary;
  readonly unresolvedRunIds?: readonly string[];
  readonly errorCode?: string;
}

export interface WaitAlias {
  readonly requestId: string;
  readonly ref: string;
  readonly kind: 'run' | 'case';
}

export interface WaitCounts {
  readonly total: number;
  readonly pending: number;
  readonly settled: number;
  readonly standby: number;
  readonly superseded: number;
  readonly error: number;
}

export interface WaitNextContinuation {
  readonly targets: readonly WaitTarget[];
  readonly mode?: WaitMode;
  readonly timeoutSec?: number;
}

export interface SubmitWaitReceipt {
  readonly requestId: string;
  readonly runId?: string;
  readonly workerId?: string;
  readonly caseId?: string;
  readonly requestSegment?: number;
  readonly requestWaitId?: string;
  readonly segment?: number;
  readonly waitId?: string;
  readonly state?: string;
  readonly status?: string;
  readonly revision?: number;
  readonly keep?: boolean;
  readonly executed?: boolean;
  readonly replayed?: boolean;
  readonly action?: string;
  readonly template?: string;
  readonly policy?: V6RoomPolicy | null;
  readonly runIds?: readonly string[];
  readonly broadcastPostId?: number;
  readonly incomplete?: boolean;
  readonly missingMembers?: readonly string[];
}

export interface WaitOutput {
  readonly tool: 'overseer_wait' | 'overseer_submit_wait';
  readonly mode: WaitMode;
  readonly timedOut: boolean;
  readonly cancelled: false;
  readonly items: readonly WaitItem[];
  readonly aliases: readonly WaitAlias[];
  readonly counts: WaitCounts;
  readonly nextWait: WaitNextContinuation | null;
  readonly receipt?: SubmitWaitReceipt;
  readonly advisories?: readonly string[];
  readonly truncated?: boolean;
}

export const MAX_WAIT_ID_LENGTH = 280 as const;

export interface ParsedWaitId {
  readonly caseId: string;
  readonly segment: number;
  readonly waitId: string;
}

/**
 * 严格解析 waitId：`<caseId>.s<正安全整数>`，无前导零，总长 <= 280。
 */
export function parseWaitId(raw: string): ParsedWaitId | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_WAIT_ID_LENGTH) {
    return null;
  }
  const match = /^([^\s.]+)\.s([1-9][0-9]*)$/.exec(raw);
  if (!match) return null;
  const caseId = match[1]!;
  const segText = match[2]!;
  const segment = Number(segText);
  if (!Number.isSafeInteger(segment) || segment < 1 || String(segment) !== segText) {
    return null;
  }
  return { caseId, segment, waitId: raw };
}

export function assertValidWaitId(raw: string): ParsedWaitId {
  const parsed = parseWaitId(raw);
  if (!parsed) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `非法的 waitId（必须符合 <caseId>.s<正安全整数>、无前导零且长度 <= ${MAX_WAIT_ID_LENGTH}）：${String(raw)}`,
      { reason: 'invalid_wait_id' },
    );
  }
  return parsed;
}

/**
 * V6 单轨请求追踪归属规则（submit-wait.ts 与 wait-orchestrator.ts 共享）：
 * - overseer_case（open / step）始终按 Case 段追踪；
 * - overseer_dispatch（无论 keep:false/true 或按 workerId 续问）有 runId 时一律按 Run 终态追踪。
 */
export function resolveRequestWaitTrackingKind(input: {
  readonly op?: 'dispatch' | 'case';
  readonly receipt?: Readonly<Record<string, unknown>> | null;
  readonly payload?: Readonly<Record<string, unknown>> | null;
  readonly submittedRunId?: string;
  readonly submittedCaseId?: string;
}): 'run' | 'case' {
  if (input.op === 'case') {
    return 'case';
  }
  const action =
    typeof input.receipt?.['action'] === 'string'
      ? input.receipt['action']
      : typeof input.payload?.['action'] === 'string'
        ? input.payload['action']
        : undefined;
  if (action === 'open' || action === 'step') {
    return 'case';
  }
  return input.submittedRunId ? 'run' : 'case';
}
