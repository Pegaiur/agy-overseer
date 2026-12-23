// packages/protocol/src/ports.ts — 纯 type Port 接口（供 @ovsr/sidecar 内存测试解耦，零运行时代码）

import type {
  CaseState,
  DoneSignalPayload,
  ExitEnvelope,
  PendingWake,
  RunStatus,
  StopEvidence,
  TerminalRunStatus,
  TurnContext,
  WorkspaceProbeResult,
} from './domain.ts';
import type { ParsedOvsrAction } from './settlement.ts';

export interface StoreStartCasePortInput {
  readonly requestId: string;
  readonly instanceId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly frozenCwd: string;
  readonly workspace: WorkspaceProbeResult;
  readonly title: string;
  readonly brief: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: 'read' | 'write';
  readonly canonicalIntent: string;
  readonly actorSubject?: string;
  readonly conversationId?: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly maxRuns?: number;
}

export interface StoreStartCasePortResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly segment: number;
  readonly revision: number;
  readonly waitId: string;
  readonly replayed: boolean;
}

export interface StoreSettlementPortInput {
  readonly runId: string;
  readonly instanceId: string;
  readonly status: TerminalRunStatus;
  readonly reason?: string | null;
  readonly bindingPatch?: Readonly<Record<string, unknown>>;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly stopEvidence?: StopEvidence | null;
  readonly ovsrAction?: ParsedOvsrAction | null;
  readonly stoppedDuringSettlement?: boolean;
  readonly refundBudget?: boolean;
  readonly deliveryPayload?: Readonly<Record<string, unknown>> | null;
}

export interface StoreSettlementPortResult {
  readonly caseId: string;
  readonly runId: string;
  readonly runStatus: TerminalRunStatus;
  readonly caseState: CaseState;
  readonly revision: number;
  readonly exit: ExitEnvelope;
  readonly unresolvedRunIds: readonly string[];
  readonly refunded: boolean;
}

export interface StoreRecoverPortResult {
  readonly recoveredRunIds: readonly string[];
  readonly recoveredCaseIds: readonly string[];
  readonly finalizedStopPostIds: readonly number[];
  readonly pendingWakes: readonly PendingWake[];
}

export interface StorePort {
  startCase(input: StoreStartCasePortInput): StoreStartCasePortResult;
  markBeforeSend(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
  }): void;
  markStarted(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string;
  }): void;
  markStopping(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly reason?: string;
  }): void;
  commitRunSettlementAndAdvance(input: StoreSettlementPortInput): StoreSettlementPortResult;
  recover(input: { readonly instanceId: string }): StoreRecoverPortResult;
  clearPendingWakes(input: { readonly caseId: string; readonly wakeKeys?: readonly string[] }): void;
  close(): void;
}

export interface DriverRunHandlePort {
  readonly runId: string;
  cancel(cause: string): Promise<StopEvidence>;
  wait(): Promise<{
    readonly status: TerminalRunStatus;
    readonly reason?: string;
    readonly summary?: string;
    readonly ovsrAction?: ParsedOvsrAction | null;
    readonly stopEvidence?: StopEvidence | null;
  }>;
}

export interface DriverPort {
  readonly id: string;
  startTurn(context: TurnContext): Promise<DriverRunHandlePort>;
}

export interface ProcessTreeStopResult {
  readonly cause: string;
  readonly endTurnReceived: boolean;
  readonly evidence: StopEvidence;
}

export interface ProcessTreePort {
  readonly endTurnReceived: boolean;
  markEndTurnReceived(): void;
  stop(cause: string): Promise<ProcessTreeStopResult>;
}

export interface SignalsPort {
  writeDone(id: string, payload: DoneSignalPayload): Promise<string>;
  readDone(id: string): DoneSignalPayload | null;
  prune(): number;
}

export interface RunStatusSnapshotPort {
  readonly runId: string;
  readonly caseId: string;
  readonly status: RunStatus;
  readonly reason: string | null;
  readonly releasedAt: string | null;
}
