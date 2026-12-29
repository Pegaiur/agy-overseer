// packages/store/src/store-handle.ts — StoreHandle 对外接口定义（独立类型叶模块，避免 index.ts 贴顶）

import type {
  PendingWakeEntryPort,
  ResolvedCaseSourceEntry,
  RunLiveness,
  SendState,
  StoreActivityCountsPort,
  StoreCaseControlPortResult,
  StorePort,
  StoreRecoverPortResult,
  StoreSettlementFallbackPortInput,
  StoreSettlementFallbackPortResult,
  StoreSettlementPortResult,
  StoreStartCasePortResult,
} from '@ovsr/protocol';
import type { WorktreeRetentionVerifier } from './board-projection.ts';
import type {
  BoardCaseDetailResult,
  BoardRunDetailResult,
  ListBoardOptions,
  ListBoardResult,
  listBoardWorkspacesRead,
} from './board-queries.ts';
import type { queryBoardArtifactSliceRead } from './board-projection.ts';
import type {
  CaseDetailReadOptions,
  CaseDetailView,
  CaseStatusView,
  KeysetPage,
  ListCasesOptions,
  ListRunsOptions,
  PostView,
  ProjectSummaryView,
  RequestQueryView,
  RunDetailView,
  RunStatusView,
  WorkspaceView,
} from './queries.ts';
import type {
  QueryArtifactInput,
  QueryArtifactViewResult,
  QueryCaseListOptions,
  QueryListRunsOptions,
  queryCaseListView,
  queryListRunsView,
  queryProjectsView,
  queryReconcileTargetRead,
  queryRunDetailView,
  queryRunStatusView,
} from './queries-views.ts';
import type {
  QueryWorkersViewOptions,
  WorkerRunHistoryEntry,
  WorkersViewResult,
} from './queries-workers.ts';
import type { FreezeCaseSourcesInput } from './source-freeze.ts';
import type {
  BlindVisibilityContext,
  VisibilityViewer,
  WorkerSourceEligibility,
} from './visibility.ts';
import type { SettleAndAdvanceInput, SettleAndAdvanceResult } from './writes-advance.ts';
import type { CloseCaseInput, PauseCaseInput } from './writes-case-control.ts';
import type {
  PublishBroadcastInput,
  PublishBroadcastResult,
  StartMultiCaseInput,
  StartMultiCaseResult,
} from './writes-case-multi.ts';
import type {
  ReserveCaseRunsInput,
  ReserveCaseRunsResult,
  ReserveInlinePeerAskInput,
  ReserveInlinePeerAskResult,
  TransitionIdleCaseToWaitingInput,
} from './writes-case-reserve.ts';
import type {
  FinalizeStopInput,
  ReleaseRunInput,
  ReleaseRunResult,
  ReserveStopInput,
  ReserveStopResult,
} from './writes-control.ts';
import type { ResumeCaseInput, ResumeCaseResult } from './writes-resume.ts';
import type {
  OpenV6RoomInput,
  OpenV6RoomResult,
  StepV6RoomInput,
  StepV6RoomResult,
} from './writes-case-step.ts';
import type { CommitSettlementInput } from './writes-settle.ts';
import type { StartCaseInput } from './writes-start-run.ts';
import type {
  ContinueWorkerDispatchInput,
  CreateWorkerDispatchInput,
  RetireWorkerInput,
  RetireWorkerResult,
  WorkerDispatchResult,
} from './writes-worker.ts';

export interface StoreHandle extends StorePort {
  readonly dbPath: string;
  readonly schemaVersion: number;
  ping(): number;
  startCase(input: StartCaseInput): StoreStartCasePortResult;
  startCase(input: StartMultiCaseInput): StartMultiCaseResult;
  reserveKeys(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly sessionKey?: string | null;
    readonly replaceSessionKey?: boolean;
    readonly memoryKey?: string | null;
    readonly pendingThreadId?: string | null;
    readonly workerInstanceId?: string | null;
    readonly bindingPatch?: Readonly<Record<string, unknown>>;
    readonly now?: string;
  }): void;
  updateRunBinding(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding: Readonly<Record<string, unknown>>;
    readonly now?: string;
  }): void;
  markBeforeSend(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly now?: string;
  }): { readonly sendState: SendState };
  markStarted(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string;
    readonly execution?: Readonly<Record<string, unknown>>;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly now?: string;
  }): void;
  recordRunActivity(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string | null;
    readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
    readonly liveness?: RunLiveness;
    readonly now?: string;
  }): void;
  markStopping(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly reason?: string;
    readonly now?: string;
  }): void;
  commitRunSettlementAndAdvance(input: CommitSettlementInput): StoreSettlementPortResult;
  commitSettlementFallback(
    input: StoreSettlementFallbackPortInput,
  ): StoreSettlementFallbackPortResult;
  recover(input: { readonly instanceId: string; readonly now?: string }): StoreRecoverPortResult;
  listPendingWakes(): readonly PendingWakeEntryPort[];
  clearPendingWakes(input: {
    readonly caseId: string;
    readonly wakeKeys?: readonly string[];
    readonly now?: string;
  }): void;
  reserveStopControl(input: ReserveStopInput): ReserveStopResult;
  finalizeStopControl(input: FinalizeStopInput): Readonly<Record<string, unknown>>;
  releaseRun(input: ReleaseRunInput): ReleaseRunResult;
  pauseCase(input: PauseCaseInput): StoreCaseControlPortResult;
  closeCase(input: CloseCaseInput): StoreCaseControlPortResult & {
    readonly acceptedVersion?: number | string;
    readonly reviewId?: number | string;
    readonly currentV?: number;
  };
  startMultiMemberCase(input: StartMultiCaseInput): StartMultiCaseResult;
  createWorkerDispatch(input: CreateWorkerDispatchInput): WorkerDispatchResult;
  continueWorkerDispatch(input: ContinueWorkerDispatchInput): WorkerDispatchResult;
  retireWorker(input: RetireWorkerInput): RetireWorkerResult;
  openV6Room(input: OpenV6RoomInput): OpenV6RoomResult;
  stepV6Room(input: StepV6RoomInput): StepV6RoomResult;
  resumeCase(input: ResumeCaseInput): ResumeCaseResult;
  reserveCaseRuns(input: ReserveCaseRunsInput): ReserveCaseRunsResult;
  reserveInlinePeerAsk(input: ReserveInlinePeerAskInput): ReserveInlinePeerAskResult;
  transitionIdleCaseToWaiting(
    input: TransitionIdleCaseToWaitingInput,
  ): { readonly transitioned: boolean; readonly revision: number };
  publishBroadcastAndReserve(input: PublishBroadcastInput): PublishBroadcastResult;
  settleRunAndAdvanceWithSavepoint(input: SettleAndAdvanceInput): SettleAndAdvanceResult;
  recordDeferredPeerFailure(input: {
    readonly caseId: string;
    readonly segment: number;
    readonly solicitPostId?: number;
    readonly reason: string;
    readonly sourceRunId?: string;
    readonly askerMemberIds?: readonly string[];
    readonly questionPostIds?: readonly number[];
  }): void;
  freezeCaseSources(input: FreezeCaseSourcesInput): readonly ResolvedCaseSourceEntry[];
  getBlindVisibilityContext(caseId: string): BlindVisibilityContext;
  checkRunEligibleForWorkerSource(runId: string): WorkerSourceEligibility;
  isPostVisibleToWorker(ctx: BlindVisibilityContext, postId: number): boolean;
  hasActiveDirectRunForSolicit(caseId: string, solicitPostId: number, excludeRunId?: string): boolean;
  queryRequest(requestId: string, viewer?: VisibilityViewer): RequestQueryView | null;
  queryRunStatus(runId: string, viewer?: VisibilityViewer): RunStatusView | null;
  queryCaseStatus(caseId: string): CaseStatusView | null;
  queryRunDetail(runId: string, viewer?: VisibilityViewer): RunDetailView | null;
  queryCaseDetail(caseId: string, options?: CaseDetailReadOptions): CaseDetailView | null;
  queryCaseDetailAllPosts(
    caseId: string,
    options?: { readonly viewer?: VisibilityViewer; readonly afterPostId?: number },
  ): CaseDetailView | null;
  queryWorkspace(workspaceId: string): WorkspaceView | null;
  queryListRunsView(options?: QueryListRunsOptions): ReturnType<typeof queryListRunsView>;
  queryCaseListView(options?: QueryCaseListOptions): ReturnType<typeof queryCaseListView>;
  queryRunStatusView(runId: string, viewer?: VisibilityViewer): ReturnType<typeof queryRunStatusView>;
  queryRunDetailView(runId: string, viewer?: VisibilityViewer): ReturnType<typeof queryRunDetailView>;
  queryCaseStatusView(caseId: string): CaseStatusView | null;
  queryCaseDetailView(caseId: string, options?: CaseDetailReadOptions): CaseDetailView | null;
  queryProjectsView(options?: Parameters<typeof queryProjectsView>[1]): ReturnType<typeof queryProjectsView>;
  queryWorkersView(options?: QueryWorkersViewOptions): WorkersViewResult;
  queryWorkerRunHistory(
    workerId: string,
    options?: { readonly limit?: number },
  ): readonly WorkerRunHistoryEntry[];
  queryArtifactView(input: QueryArtifactInput): QueryArtifactViewResult;
  queryRequestView(requestId: string, viewer?: VisibilityViewer): RequestQueryView | null;
  queryReconcileTarget(runId: string, viewer?: VisibilityViewer): ReturnType<typeof queryReconcileTargetRead>;
  queryAllCaseReplies(caseId: string, viewer?: VisibilityViewer): readonly PostView[];
  extractExplicitMemberSessionKey(
    caseId: string,
    memberId: string,
    memberIndex: number,
    rosterLength: number,
    adapter?: string,
    runId?: string,
  ): string | null;
  listRuns(options?: ListRunsOptions): KeysetPage<RunStatusView>;
  listCases(options?: ListCasesOptions): KeysetPage<CaseStatusView>;
  listBoard(options?: ListBoardOptions): ListBoardResult;
  queryBoardRunDetail(
    runId: string,
    options?: {
      readonly runsDir?: string;
      readonly viewer?: VisibilityViewer;
      readonly retentionVerifier?: WorktreeRetentionVerifier;
    },
  ): BoardRunDetailResult | null;
  queryBoardCaseDetail(
    caseId: string,
    options?: {
      readonly afterPostId?: number;
      readonly limit?: number;
      readonly viewer?: VisibilityViewer;
    },
  ): BoardCaseDetailResult | null;
  queryBoardArtifactSlice(input: {
    readonly runId: string;
    readonly artifactKind: 'report' | 'diff';
    readonly offset?: number;
    readonly limit?: number;
    readonly runsDir?: string;
    readonly viewer?: VisibilityViewer;
    readonly readFileBytes?: (filePath: string) => Uint8Array;
  }): ReturnType<typeof queryBoardArtifactSliceRead>;
  listBoardWorkspaces(): ReturnType<typeof listBoardWorkspacesRead>;
  listProjects(): readonly ProjectSummaryView[];
  getActivityCounts(): StoreActivityCountsPort;
  close(): void;
}
