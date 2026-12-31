// packages/protocol/src/ports.ts — 纯 type Port 接口（供 @ovsr/sidecar 内存测试解耦，零运行时代码）

import type {
  CaseState,
  CaseTemplate,
  DoneSignalPayload,
  ExitClass,
  PendingWake,
  PostKind,
  RunAccess,
  RunStatus,
  SendState,
  StopEvidence,
  TerminalRunStatus,
  TurnContext,
  WorkspaceKind,
  WorkspaceProbeResult,
} from './domain.ts';
import type {
  ActiveRunSummary,
  ConfigDiagnosticsSnapshot,
  DeliveryAssessment,
  HermesGatewayState,
  RunLiveness,
} from './driver-policy.ts';
import type { ExecutionSummary } from './execution-summary.ts';
import type { ProtocolExitEnvelope } from './exit-boundary.ts';
import type { SelectedReport } from './wait.ts';
import type {
  BeforeImageEvidence,
  DeliveredContextMetadata,
  DriverCapabilitiesRequirement,
  DriverProbeResult,
  DriverStopCapability,
  EffectiveCapabilitiesResult,
  ImageAttachmentSpec,
  PeerToolApprovalRule,
  UsageSummary,
  WorktreeAttachment,
} from './drivers.ts';
import type { ParsedOvsrAction } from './settlement.ts';
import type { NormalizedCaseSourceInput, ResolvedCaseSourceEntry } from './sources.ts';

export type { DriverStopCapability } from './drivers.ts';

export interface DriverCapabilitiesPort {
  readonly stop: DriverStopCapability | null;
}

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
  readonly caseId?: string;
  readonly runId?: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly explicitMemoryKey?: string;
  readonly workerId?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly maxRuns?: number;
  readonly workspaceKind?: WorkspaceKind;
  readonly baseCommit?: string | null;
  readonly workspaceLifecycleExtra?: Readonly<Record<string, unknown>>;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly resolvedSources?: readonly ResolvedCaseSourceEntry[];
  readonly inputPayload?: Readonly<Record<string, unknown>>;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
  readonly codexDefaultEphemeral?: boolean;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly controlIntentMeta?: Readonly<Record<string, unknown>>;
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
  readonly deliveryAssessment?: DeliveryAssessment | null;
  readonly stoppedDuringSettlement?: boolean;
  readonly preStartBlocked?: boolean;
  readonly refundBudget?: boolean;
  readonly deliveryPayload?: Readonly<Record<string, unknown>> | null;
}

/** 单轨退出信封快照（保留 exitClass / triggerRunId 只读兼容别名）。 */
export type ExitEnvelopeSnapshotPort = ProtocolExitEnvelope & {
  readonly exitClass?: ExitClass;
  readonly triggerRunId?: string;
};

export interface StoreSettlementPortResult {
  readonly caseId: string;
  readonly runId: string;
  readonly runStatus: TerminalRunStatus;
  readonly caseState: CaseState;
  readonly revision: number;
  readonly exit: ExitEnvelopeSnapshotPort;
  readonly unresolvedRunIds: readonly string[];
  readonly refunded: boolean;
}

export interface StoreSettlementFallbackPortInput {
  readonly runId: string;
  readonly instanceId: string;
  readonly reason?: string | null;
  readonly diagnosticMessage?: string | null;
  readonly now?: string;
}

export interface StoreSettlementFallbackPortResult {
  readonly applied: boolean;
  readonly caseId: string;
  readonly runId: string;
  readonly segment: number;
  readonly runStatus: RunStatus;
  readonly reason: string | null;
  readonly caseState: CaseState;
  readonly revision: number;
  readonly isInlinePeerChild: boolean;
  readonly parentRunId: string | null;
  readonly transitionedCase: boolean;
  readonly deferredCaseTransition: boolean;
}

export interface SidecarUnresolvedSettlementFault {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly reason: string;
  readonly count: number;
  readonly failedAt: string;
}

export interface StoreRecoverPortResult {
  readonly recoveredRunIds: readonly string[];
  readonly recoveredCaseIds: readonly string[];
  readonly finalizedStopPostIds: readonly number[];
  readonly pendingWakes: readonly PendingWake[];
}

export interface StoreReserveStopPortResult {
  readonly replayed: boolean;
  readonly pending: boolean;
  readonly postId: number;
  readonly caseId: string;
  readonly targetRunIds: readonly string[];
  readonly revision: number;
  readonly receipt: Readonly<Record<string, unknown>>;
}

export interface StoreReleaseRunPortResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly action: 'release';
  readonly state: CaseState;
  readonly segment: number;
  readonly waitId: string;
  readonly runId: string;
  readonly releasedRunId: string;
  readonly releasedWorkspaceWrite: boolean;
  readonly revision: number;
  readonly releasedAt: string;
  readonly unresolvedRunIds: readonly string[];
  readonly replayed: boolean;
}

export interface StoreCaseControlPortResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly action: 'close';
  readonly state: CaseState;
  readonly revision: number;
  readonly segment: number;
  readonly waitId: string;
  readonly replayed: boolean;
}

export interface RunStatusSnapshotPort {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly instanceId: string;
  readonly status: RunStatus;
  readonly reason: string | null;
  readonly sendState: SendState;
  readonly turnId?: string | null;
  readonly activityText: string | null;
  readonly isUnresolvedUnknown: boolean;
  readonly stopEvidence: StopEvidence | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly releasedAt: string | null;
  /** V6 独立 Worker 运行联读字段（仅归属 V6 Worker 行时填充）。 */
  readonly workerId?: string;
  readonly workerRevision?: number;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly visibilityReason?: string;
  readonly executionSummary?: ExecutionSummary;
  readonly configDiagnostics?: ConfigDiagnosticsSnapshot;
  readonly sandbox?: string | null;
  readonly gatewayState?: HermesGatewayState | null;
  readonly liveness?: RunLiveness;
  readonly warnings?: readonly string[];
}

export interface CaseStatusSnapshotPort {
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly conversationId?: string | null;
  readonly title: string;
  readonly state: CaseState;
  readonly reason: string | null;
  readonly revision: number;
  readonly segment: number;
  readonly remainingRuns: number;
  readonly currentV: number;
  readonly currentQ: number;
  readonly activeRunCount: number;
  readonly unresolvedRunIds: readonly string[];
  readonly exit: ExitEnvelopeSnapshotPort | null;
  readonly selectedReports?: readonly SelectedReport[] | null;
  readonly activeRuns?: readonly ActiveRunSummary[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface RequestSnapshotPort {
  readonly requestId: string;
  readonly postId: number;
  readonly caseId: string;
  readonly segment: number;
  readonly action: string | null;
  readonly pending: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receipt: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface WorkspaceSnapshotPort {
  readonly id: string;
  readonly checkoutKey: string;
  readonly checkoutRoot: string;
  readonly repoKey: string;
  readonly kind: string;
  readonly baseCommit: string | null;
  readonly ownerCaseId: string | null;
  readonly writerRunId: string | null;
  readonly lifecycle: Readonly<Record<string, unknown>>;
}

export interface PostSnapshotPort {
  readonly id: number;
  readonly caseId: string;
  readonly segment: number;
  readonly kind: PostKind;
  readonly fromMember: string | null;
  readonly toMembers: readonly string[] | null;
  readonly refPostId: number | null;
  readonly sourceRunId: string | null;
  readonly requestId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receipt: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
}

export interface RunDetailSnapshotPort extends RunStatusSnapshotPort {
  readonly triggerPostId: number | null;
  readonly workspaceId: string | null;
  readonly sessionKey: string | null;
  readonly memoryKey: string | null;
  readonly turnId: string | null;
  readonly input: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly workspace: WorkspaceSnapshotPort | null;
}

export interface CaseDetailSnapshotPort extends CaseStatusSnapshotPort {
  readonly brief: string;
  readonly actorSubject: string | null;
  readonly conversationId: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly members: readonly Record<string, unknown>[];
  readonly returnHolds: readonly unknown[] | Readonly<Record<string, number>>;
  readonly runs: readonly RunStatusSnapshotPort[];
  readonly posts: readonly PostSnapshotPort[];
  readonly workspaces: readonly WorkspaceSnapshotPort[];
}

export interface KeysetPagePort<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface ProjectSummarySnapshotPort {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly caseCount: number;
  readonly activeCaseCount: number;
  readonly lastUpdatedAt: string;
}

export interface PendingWakeEntryPort {
  readonly caseId: string;
  readonly wake: PendingWake;
}

export interface StoreActivityCountsPort {
  readonly activeRuns: number;
  readonly activeCases: number;
  readonly waitingCases: number;
}

export interface StorePort {
  startCase(input: StoreStartCasePortInput): StoreStartCasePortResult;
  reserveKeys(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly sessionKey?: string | null;
    readonly replaceSessionKey?: boolean;
    readonly memoryKey?: string | null;
    readonly pendingThreadId?: string | null;
    readonly workerInstanceId?: string | null;
    readonly bindingPatch?: Readonly<Record<string, unknown>>;
  }): void;
  updateRunBinding(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding: Readonly<Record<string, unknown>>;
  }): void;
  markBeforeSend(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
  }): { readonly sendState: SendState };
  markStarted(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string;
    readonly execution?: Readonly<Record<string, unknown>>;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
  }): void;
  recordRunActivity(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string | null;
    readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
    readonly liveness?: RunLiveness;
  }): void;
  markStopping(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly reason?: string;
  }): void;
  commitRunSettlementAndAdvance(input: StoreSettlementPortInput): StoreSettlementPortResult;
  commitSettlementFallback(
    input: StoreSettlementFallbackPortInput,
  ): StoreSettlementFallbackPortResult;
  recover(input: { readonly instanceId: string }): StoreRecoverPortResult;
  listPendingWakes(): readonly PendingWakeEntryPort[];
  clearPendingWakes(input: { readonly caseId: string; readonly wakeKeys?: readonly string[] }): void;
  reserveStopControl(input: {
    readonly requestId: string;
    readonly runId?: string;
    readonly caseId?: string;
    readonly workerId?: string;
    readonly expectedRevision?: number;
    readonly reason?: string;
  }): StoreReserveStopPortResult;
  finalizeStopControl(input: {
    readonly postId: number;
    readonly requestId: string;
    readonly receipt: Readonly<Record<string, unknown>>;
  }): Readonly<Record<string, unknown>>;
  releaseRun(input: {
    readonly requestId: string;
    readonly runId: string;
    readonly caseId?: string;
    readonly expectedRevision?: number;
    readonly reason?: string;
  }): StoreReleaseRunPortResult;
  closeCase(input: {
    readonly requestId: string;
    readonly caseId: string;
    readonly expectedRevision?: number;
    readonly reason?: string;
  }): StoreCaseControlPortResult;
  queryRequest(requestId: string, viewer?: 'external' | 'internal_gather'): RequestSnapshotPort | null;
  queryRunStatus(runId: string): RunStatusSnapshotPort | null;
  queryCaseStatus(caseId: string): CaseStatusSnapshotPort | null;
  queryRunDetail(runId: string): RunDetailSnapshotPort | null;
  queryCaseDetail(caseId: string): CaseDetailSnapshotPort | null;
  queryWorkspace(workspaceId: string): WorkspaceSnapshotPort | null;
  listRuns(options?: {
    readonly caseId?: string;
    readonly status?: RunStatus;
    readonly limit?: number;
    readonly cursor?: string;
  }): KeysetPagePort<RunStatusSnapshotPort>;
  listCases(options?: {
    readonly projectId?: string;
    readonly state?: CaseState;
    readonly limit?: number;
    readonly cursor?: string;
  }): KeysetPagePort<CaseStatusSnapshotPort>;
  listProjects(): readonly ProjectSummarySnapshotPort[];
  getActivityCounts(): StoreActivityCountsPort;
  close(): void;
}

export interface DriverActivityMetaPort {
  readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly liveness?: RunLiveness;
}

export interface DriverStartHooksPort {
  onBound?(binding: Readonly<Record<string, unknown>>): Promise<void> | void;
  onBeforeSend?(patch?: {
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly sessionKey?: string;
    readonly memoryKey?: string;
  }): Promise<void> | void;
  onStarted?(patch?: {
    readonly activityText?: string;
    readonly execution?: Readonly<Record<string, unknown>>;
    readonly binding?: Readonly<Record<string, unknown>>;
  }): Promise<void> | void;
  assertCurrent?(): Promise<void> | void;
  onActivity?(
    text: string,
    message?: string,
    kind?: string,
    meta?: DriverActivityMetaPort,
  ): void;
}

export interface StructuredPromptPort {
  /** 已包裹的背景证据段（不含系统纪律与任务指令）。 */
  readonly wrappedContext?: string;
  /** 是否处于盲审隔离回合（为 true 时禁泄露同侪问询工具名）。 */
  readonly blindIsolated?: boolean;
  /** 附加系统纪律段（如多成员首轮/delta [协作动作规范]）。 */
  readonly disciplineSections?: readonly string[];
  /** 任务指令段（[成员身份]、历史公开指令、当轮指令、同伴问询、续问指令、现检出核实提示等）。 */
  readonly instructionBlocks?: readonly string[];
}

export interface DriverStartContextPort extends TurnContext {
  readonly runId: string;
  readonly instanceId: string;
  readonly artifactDir?: string;
  readonly hooks?: DriverStartHooksPort;
  readonly rawPrompt?: string;
  readonly structuredPrompt?: StructuredPromptPort;
  readonly prompt?: string;
  readonly entryPaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly imagePaths?: readonly (string | ImageAttachmentSpec)[];
  readonly images?: readonly ImageAttachmentSpec[];
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly sessionKey?: string;
  readonly sessionDir?: string;
  readonly keepSessionDir?: boolean;
  readonly memberSlot?: number;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly acp?: {
    readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  };
  readonly deadlineAt?: number;
  readonly runsDir?: string;
  /** 为 true 时由宿主（Sidecar）统一归档 report.md，驱动自身不得重复写盘。 */
  readonly managedReportArchive?: boolean;
  readonly worktree?: WorktreeAttachment;
  readonly caseContextEmbeddedInRawPrompt?: boolean;
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly pendingDeliveryMeta?: DeliveredContextMetadata;
  readonly peerToolApproval?: PeerToolApprovalRule;
  /** Codex 驱动扩展字段（可选，向后兼容）。 */
  readonly threadId?: string;
  readonly expectedLastTurnId?: string;
  readonly expectEmptyThreadHistory?: boolean;
  readonly ephemeral?: boolean;
  readonly projectName?: string;
  readonly fallbackProjectName?: string;
  readonly threadTitle?: string;
  readonly threadTitleKind?: 'blind_placeholder' | 'topic';
  readonly expectedBlindTitle?: string;
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
  readonly workerId?: string;
  /** V6 运行期 Worker 实例 ID（wrk-<uuid>），用于 AGY Worker 持久目录归属校验与跨房会话链。 */
  readonly workerInstanceId?: string;
  /** Hermes 驱动扩展字段（可选，向后兼容）。 */
  readonly hermesHome?: string;
  readonly hermes?: {
    readonly hermesHome?: string;
    readonly externalGateway?: boolean;
    readonly memoryScope?: string | null;
  };
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly externalGateway?: boolean;
  readonly independentBlind?: boolean;
  readonly checkoutKey?: string;
}

export interface DriverRunOutcomePort {
  readonly status: TerminalRunStatus;
  readonly reason?: string;
  readonly summary?: string;
  readonly preview?: string;
  readonly reportText?: string;
  readonly ovsrAction?: ParsedOvsrAction | null;
  readonly stopEvidence?: StopEvidence | null;
  readonly endTurnReceived?: boolean;
  readonly preStartBlocked?: boolean;
  /** 隔离工作树写轮空正文延后至 Sidecar 取得权威冻结 reviewBasis 后再统一裁决。 */
  readonly deferredEmptyOutputCheck?: boolean;
  readonly bindingPatch?: Readonly<Record<string, unknown>>;
  readonly executionPatch?: Readonly<Record<string, unknown>>;
  readonly usageSummary?: UsageSummary;
  readonly activityText?: string;
  readonly message?: string;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly beforeImages?: readonly BeforeImageEvidence[];
}

export interface DriverRunHandlePort {
  readonly runId: string;
  readonly capabilities: DriverCapabilitiesPort;
  readonly endTurnReceived: boolean;
  stop(cause: string): Promise<StopEvidence | null>;
  wait(): Promise<DriverRunOutcomePort>;
  requestReadback?(): Promise<void> | void;
}

export interface DriverPort {
  readonly id: string;
  readonly capabilities: DriverCapabilitiesPort;
  start(context: DriverStartContextPort): Promise<DriverRunHandlePort>;
  dispose?(): Promise<void> | void;
}

export interface DriverProbeOptionsPort {
  readonly bypassCache?: boolean;
  readonly timeoutMs?: number;
}

export interface DriverRegistryPort {
  getAdapter(id: string): DriverPort;
  hasAdapter(id: string): boolean;
  probe?(id: string, options?: DriverProbeOptionsPort): Promise<DriverProbeResult>;
  probeAll?(): Promise<Readonly<Record<string, DriverProbeResult>>>;
  resolveEffectiveCapabilities?(
    id: string,
    options?: {
      readonly probeResult?: DriverProbeResult;
      readonly probeMap?: Readonly<Record<string, DriverProbeResult>>;
      readonly required?: DriverCapabilitiesRequirement;
    },
  ): EffectiveCapabilitiesResult;
  disposeAll(): Promise<void>;
}

export interface ProcessTreeStopResult {
  readonly cause: string;
  readonly endTurnReceived: boolean;
  readonly evidence: StopEvidence;
}

export interface ProcessTreeStopOptions {
  readonly budgetMs?: number;
  readonly skipGracefulWait?: boolean;
}

export interface ProcessTreePort {
  readonly endTurnReceived: boolean;
  markEndTurnReceived(): void;
  stop(cause: string, options?: ProcessTreeStopOptions): Promise<ProcessTreeStopResult>;
}

export interface SignalsPort {
  writeDone(id: string, payload: DoneSignalPayload): Promise<string>;
  readDone(id: string): DoneSignalPayload | null;
  prune(): number;
}
