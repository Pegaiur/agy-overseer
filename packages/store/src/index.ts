// packages/store/src/index.ts — @ovsr/store 账本层主入口（严格仅动态 await import('node:sqlite')）

import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  type PendingWakeEntryPort,
  type RunLiveness,
  type SendState,
  type StoreActivityCountsPort,
  type StoreCaseControlPortResult,
  type StorePort,
  type StoreRecoverPortResult,
  type StoreSettlementFallbackPortInput,
  type StoreSettlementFallbackPortResult,
  type StoreSettlementPortResult,
  type StoreStartCasePortResult,
} from '@ovsr/protocol';
import { realpathSafe } from '@ovsr/platform';
import {
  getImmediateTransactionErrorMeta,
  isProvablyUncommittedSqliteBusy,
  isTransientSqliteBusyError,
  type ImmediateTransactionErrorMeta,
  type ImmediateTransactionRollbackState,
  type ImmediateTransactionStage,
  type NodeSqliteModuleLike,
} from './db-types.ts';
import {
  acquireLegacySidecarLockGuard,
  assertNoActiveLegacySidecarLock,
  type LegacySidecarLockGuard,
} from './legacy-lock.ts';
import {
  getPendingWakeLogicalId,
  isEffectiveDeliveryPayload,
  normalizeDeliveryPayloadOnRead,
  normalizePendingWakeEntry,
  normalizePendingWakesList,
  stripEphemeralBindingForExternal,
  stripEphemeralInputForExternal,
} from './legacy-payloads.ts';
import {
  EXPECTED_INDEXES,
  EXPECTED_TABLES,
  STORE_SCHEMA_VERSION,
  initializeAndVerifySchema,
} from './schema.ts';
import {
  markBeforeSendTx,
  markStartedTx,
  markStoppingTx,
  recordRunActivityTx,
  reserveKeysTx,
  startCaseTx,
  updateRunBindingTx,
  type StartCaseInput,
} from './writes-start-run.ts';
import {
  clearPendingWakesTx,
  commitRunSettlementAndAdvanceTx,
  recordDeferredPeerFailureTx,
  recoverTx,
  type CommitSettlementInput,
} from './writes-settle.ts';
import {
  commitSettlementFallbackTx,
  type CommitSettlementFallbackInput,
} from './writes-settlement-fallback.ts';
import {
  finalizeStopControlTx,
  releaseRunTx,
  reserveStopControlTx,
  type FinalizeStopInput,
  type ReleaseRunInput,
  type ReleaseRunResult,
  type ReserveStopInput,
  type ReserveStopResult,
} from './writes-control.ts';
import {
  closeCaseTx,
  pauseCaseTx,
  type CloseCaseInput,
  type PauseCaseInput,
} from './writes-case-control.ts';
import {
  publishBroadcastAndReserveTx,
  startMultiMemberCaseTx,
  type PublishBroadcastInput,
  type PublishBroadcastResult,
  type StartMultiCaseInput,
  type StartMultiCaseResult,
} from './writes-case-multi.ts';
import {
  settleRunAndAdvanceWithSavepointTx,
  type AdvanceBroadcastSpec,
  type AdvancePlanOutcome,
  type AdvanceReservationPlan,
  type AdvanceRunReservationSpec,
  type SettleAndAdvanceInput,
  type SettleAndAdvanceResult,
} from './writes-advance.ts';
import {
  resumeCaseTx,
  type ResumeCaseInput,
  type ResumeCaseResult,
} from './writes-resume.ts';
import {
  reserveCaseRunsTx,
  reserveInlinePeerAskTx,
  transitionIdleCaseToWaitingTx,
  type ReserveCaseRunsInput,
  type ReserveCaseRunsResult,
  type ReserveInlinePeerAskInput,
  type ReserveInlinePeerAskResult,
  type ReserveRunSpec,
  type TransitionIdleCaseToWaitingInput,
} from './writes-case-reserve.ts';
import {
  buildGatherBroadcastPayload,
  hasActiveDirectRunForSolicit,
  isDirectSolicitAttemptRunRow,
  loadAndBuildGatherBroadcastForSolicit,
  publishBlindSolicitInTx,
  selectLatestRepliesForSolicit,
  type ReplyCandidateLike,
  type SelectedGatherBroadcast,
} from './gather-broadcast.ts';
import {
  BLIND_HIDDEN_ACTIVITY_TEXT,
  BLIND_VISIBILITY_REASON,
  buildBlindVisibilityContext,
  buildBlindVisibilityContextBatch,
  checkRunEligibleForWorkerSource,
  isPostVisibleToWorker,
  type BlindVisibilityContext,
  type VisibilityViewer,
  type WorkerSourceEligibility,
} from './visibility.ts';
import {
  consumeReturnHold,
  parseReturnHolds,
  refundReturnHold,
  reserveReturnHold,
  restoreReturnHoldOnPreSendFailure,
  serializeReturnHolds,
  type ReturnHoldsMap,
} from './return-holds.ts';
import {
  ARTIFACT_DEFAULT_LIMIT,
  ARTIFACT_MAX_LIMIT,
  ARTIFACT_MIN_LIMIT,
  COMPACT_DEFAULT_LIMIT,
  COMPACT_LIST_BYTE_BUDGET,
  FULL_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  queryArtifactView,
  queryCaseDetailView,
  queryCaseListView,
  queryCaseStatusView,
  queryListRunsView,
  queryProjectsView,
  queryReconcileTargetRead,
  queryRequestView,
  queryRunDetailView,
  queryRunStatusView,
  resolveCaseSelectedReportsSafe,
  type CompactCaseListItem,
  type CompactRunListItem,
  type FullRunListItem,
  type QueryArtifactInput,
  type QueryArtifactViewResult,
  type QueryCaseListOptions,
  type QueryListRunsOptions,
} from './queries-views.ts';
import {
  BOARD_ARTIFACT_DEFAULT_LIMIT,
  BOARD_ARTIFACT_MAX_LIMIT,
  BOARD_ARTIFACT_MIN_LIMIT,
  mapBoardWorkspaceRow,
  projectBoardRun,
  projectCompactCase,
  projectEmbeddedCaseRun,
  queryBoardArtifactSliceRead,
  resolveAuthorizedArtifactPath,
  sanitizeEphemeralBoardRun,
  verifyLinkedWorktreeSync,
  type ProjectBoardRunOptions,
  type WorktreeRetentionVerifier,
} from './board-projection.ts';
import {
  BOARD_DEFAULT_LIMIT,
  BOARD_MAX_CURSOR_LENGTH,
  BOARD_MAX_LIMIT,
  BOARD_MIN_LIMIT,
  computeBoardFilterHash,
  decodeAndVerifyBoardCursor,
  encodeBoardCursor,
  listBoardRead,
  listBoardWorkspacesRead,
  queryBoardCaseDetailRead,
  queryBoardRunDetailRead,
  resolveBoardWorkspaceMatchPaths,
  type BoardCaseDetailResult,
  type BoardCursorPayload,
  type BoardRunDetailResult,
  type ListBoardOptions,
  type ListBoardResult,
} from './board-queries.ts';
import {
  queryAllCaseRepliesRead,
  resolveRunBindingAndEphemeralOnRead,
} from './queries-legacy-helpers.ts';
import {
  CODEX_THREAD_KEY_PREFIX,
  checkSessionAndMemoryConflicts,
  extractCodexThreadIdFromKey,
  extractExplicitSessionKeyFromStartPost,
  normalizeMemoryResourceKey,
  normalizeSessionResourceKey,
} from './session-keys.ts';
import {
  acquireWorkspaceWriteLock,
  assertWriteLockAvailable,
  type AcquireWorkspaceWriteLockInput,
  type WorkspaceWriteLockTarget,
} from './workspace-locks.ts';
import {
  getActivityCountsRead,
  listCasesRead,
  listPendingWakesRead,
  listProjectsRead,
  listRunsRead,
  queryCaseDetailAllPostsRead,
  queryCaseDetailRead,
  queryCaseStatusRead,
  queryRequestRead,
  queryRunDetailRead,
  queryRunStatusRead,
  queryWorkspaceRead,
  type CaseDetailReadOptions,
  type CaseDetailView,
  type CaseStatusView,
  type KeysetPage,
  type ListCasesOptions,
  type ListRunsOptions,
  type PostView,
  type ProjectSummaryView,
  type RequestQueryView,
  type RunDetailView,
  type RunStatusView,
  type WorkspaceView,
} from './queries.ts';

export {
  ARTIFACT_DEFAULT_LIMIT,
  ARTIFACT_MAX_LIMIT,
  ARTIFACT_MIN_LIMIT,
  BLIND_HIDDEN_ACTIVITY_TEXT,
  BLIND_VISIBILITY_REASON,
  BOARD_ARTIFACT_DEFAULT_LIMIT,
  BOARD_ARTIFACT_MAX_LIMIT,
  BOARD_ARTIFACT_MIN_LIMIT,
  BOARD_DEFAULT_LIMIT,
  BOARD_MAX_CURSOR_LENGTH,
  BOARD_MAX_LIMIT,
  BOARD_MIN_LIMIT,
  CODEX_THREAD_KEY_PREFIX,
  COMPACT_DEFAULT_LIMIT,
  COMPACT_LIST_BYTE_BUDGET,
  EXPECTED_INDEXES,
  EXPECTED_TABLES,
  FULL_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  STORE_SCHEMA_VERSION,
  acquireLegacySidecarLockGuard,
  acquireWorkspaceWriteLock,
  assertNoActiveLegacySidecarLock,
  assertWriteLockAvailable,
  buildBlindVisibilityContext,
  buildGatherBroadcastPayload,
  checkRunEligibleForWorkerSource,
  checkSessionAndMemoryConflicts,
  hasActiveDirectRunForSolicit,
  isDirectSolicitAttemptRunRow,
  isPostVisibleToWorker,
  loadAndBuildGatherBroadcastForSolicit,
  publishBlindSolicitInTx,
  selectLatestRepliesForSolicit,
  computeBoardFilterHash,
  consumeReturnHold,
  decodeAndVerifyBoardCursor,
  encodeBoardCursor,
  extractCodexThreadIdFromKey,
  extractExplicitSessionKeyFromStartPost,
  getImmediateTransactionErrorMeta,
  getPendingWakeLogicalId,
  isEffectiveDeliveryPayload,
  isProvablyUncommittedSqliteBusy,
  isTransientSqliteBusyError,
  listBoardRead,
  listBoardWorkspacesRead,
  mapBoardWorkspaceRow,
  normalizeDeliveryPayloadOnRead,
  normalizeMemoryResourceKey,
  normalizePendingWakeEntry,
  normalizePendingWakesList,
  normalizeSessionResourceKey,
  parseReturnHolds,
  projectBoardRun,
  projectCompactCase,
  projectEmbeddedCaseRun,
  queryAllCaseRepliesRead,
  queryBoardArtifactSliceRead,
  queryBoardCaseDetailRead,
  queryBoardRunDetailRead,
  refundReturnHold,
  reserveReturnHold,
  resolveAuthorizedArtifactPath,
  resolveBoardWorkspaceMatchPaths,
  resolveCaseSelectedReportsSafe,
  resolveRunBindingAndEphemeralOnRead,
  restoreReturnHoldOnPreSendFailure,
  sanitizeEphemeralBoardRun,
  serializeReturnHolds,
  stripEphemeralBindingForExternal,
  stripEphemeralInputForExternal,
  verifyLinkedWorktreeSync,
};

export type {
  AcquireWorkspaceWriteLockInput,
  AdvanceBroadcastSpec,
  AdvancePlanOutcome,
  AdvanceReservationPlan,
  AdvanceRunReservationSpec,
  BlindVisibilityContext,
  BoardCaseDetailResult,
  BoardCursorPayload,
  BoardRunDetailResult,
  CaseDetailReadOptions,
  CaseDetailView,
  CaseStatusView,
  CloseCaseInput,
  CommitSettlementFallbackInput,
  CommitSettlementInput,
  CompactCaseListItem,
  CompactRunListItem,
  FinalizeStopInput,
  FullRunListItem,
  ImmediateTransactionErrorMeta,
  ImmediateTransactionRollbackState,
  ImmediateTransactionStage,
  KeysetPage,
  LegacySidecarLockGuard,
  ListBoardOptions,
  ListBoardResult,
  ListCasesOptions,
  ListRunsOptions,
  PauseCaseInput,
  PostView,
  ProjectBoardRunOptions,
  ProjectSummaryView,
  PublishBroadcastInput,
  PublishBroadcastResult,
  QueryArtifactInput,
  QueryArtifactViewResult,
  QueryCaseListOptions,
  QueryListRunsOptions,
  ReleaseRunInput,
  ReleaseRunResult,
  ReplyCandidateLike,
  RequestQueryView,
  ReserveCaseRunsInput,
  ReserveCaseRunsResult,
  ReserveInlinePeerAskInput,
  ReserveInlinePeerAskResult,
  ReserveRunSpec,
  ReserveStopInput,
  ReserveStopResult,
  ResumeCaseInput,
  ResumeCaseResult,
  ReturnHoldsMap,
  RunDetailView,
  RunStatusView,
  SelectedGatherBroadcast,
  SettleAndAdvanceInput,
  SettleAndAdvanceResult,
  StartCaseInput,
  StartMultiCaseInput,
  StartMultiCaseResult,
  TransitionIdleCaseToWaitingInput,
  VisibilityViewer,
  WorkerSourceEligibility,
  WorkspaceView,
  WorkspaceWriteLockTarget,
  WorktreeRetentionVerifier,
};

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

/**
 * 按需动态加载 node:sqlite 并打开/核验 overseer-v4.sqlite（user_version = 5）。
 * 严格禁止顶层静态 import 或同步 require('node:sqlite')。
 */
export async function openStore(dbPath: string): Promise<StoreHandle> {
  const normalizedPath = dbPath === ':memory:' ? ':memory:' : realpathSafe(dbPath);
  if (normalizedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(normalizedPath), { recursive: true });
  }

  let sqliteMod: NodeSqliteModuleLike;
  try {
    sqliteMod = (await import('node:sqlite')) as unknown as NodeSqliteModuleLike;
  } catch (cause) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      '当前 Node.js 运行时不支持内置 SQLite（需 Node >=22.13.0）。',
      { cause, reason: 'SQLITE_UNAVAILABLE' },
    );
  }

  const db = new sqliteMod.DatabaseSync(normalizedPath);
  try {
    initializeAndVerifySchema(
      db,
      normalizedPath,
      (filePath) => new sqliteMod.DatabaseSync(filePath, { readOnly: true }),
    );
  } catch (err) {
    try {
      db.close();
    } catch {
      // 忽略关闭错误
    }
    throw err;
  }

  return {
    dbPath: normalizedPath,
    schemaVersion: STORE_SCHEMA_VERSION,
    ping(): number {
      const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      return row?.ok === 1 ? 1 : 0;
    },
    startCase(input: StartCaseInput | StartMultiCaseInput): StoreStartCasePortResult & StartMultiCaseResult {
      if ('planInput' in input) {
        return startMultiMemberCaseTx(db, input) as StoreStartCasePortResult & StartMultiCaseResult;
      }
      return startCaseTx(db, input) as StoreStartCasePortResult & StartMultiCaseResult;
    },
    reserveKeys(input) {
      reserveKeysTx(db, input);
    },
    updateRunBinding(input) {
      updateRunBindingTx(db, input);
    },
    markBeforeSend(input) {
      return markBeforeSendTx(db, input);
    },
    markStarted(input) {
      markStartedTx(db, input);
    },
    recordRunActivity(input) {
      recordRunActivityTx(db, input);
    },
    markStopping(input) {
      markStoppingTx(db, input);
    },
    commitRunSettlementAndAdvance(input: CommitSettlementInput): StoreSettlementPortResult {
      return commitRunSettlementAndAdvanceTx(db, input);
    },
    commitSettlementFallback(
      input: StoreSettlementFallbackPortInput,
    ): StoreSettlementFallbackPortResult {
      return commitSettlementFallbackTx(db, input);
    },
    recover(input) {
      return recoverTx(db, input);
    },
    listPendingWakes(): readonly PendingWakeEntryPort[] {
      return listPendingWakesRead(db);
    },
    clearPendingWakes(input) {
      clearPendingWakesTx(db, input);
    },
    reserveStopControl(input: ReserveStopInput): ReserveStopResult {
      return reserveStopControlTx(db, input);
    },
    finalizeStopControl(input: FinalizeStopInput): Readonly<Record<string, unknown>> {
      return finalizeStopControlTx(db, input);
    },
    releaseRun(input: ReleaseRunInput): ReleaseRunResult {
      return releaseRunTx(db, input);
    },
    pauseCase(input: PauseCaseInput): StoreCaseControlPortResult {
      return pauseCaseTx(db, input);
    },
    closeCase(input: CloseCaseInput) {
      return closeCaseTx(db, input);
    },
    startMultiMemberCase(input: StartMultiCaseInput): StartMultiCaseResult {
      return startMultiMemberCaseTx(db, input);
    },
    resumeCase(input: ResumeCaseInput): ResumeCaseResult {
      return resumeCaseTx(db, input);
    },
    reserveCaseRuns(input: ReserveCaseRunsInput): ReserveCaseRunsResult {
      return reserveCaseRunsTx(db, input);
    },
    reserveInlinePeerAsk(input: ReserveInlinePeerAskInput): ReserveInlinePeerAskResult {
      return reserveInlinePeerAskTx(db, input);
    },
    transitionIdleCaseToWaiting(input: TransitionIdleCaseToWaitingInput) {
      return transitionIdleCaseToWaitingTx(db, input);
    },
    publishBroadcastAndReserve(input: PublishBroadcastInput): PublishBroadcastResult {
      return publishBroadcastAndReserveTx(db, input);
    },
    settleRunAndAdvanceWithSavepoint(input: SettleAndAdvanceInput): SettleAndAdvanceResult {
      return settleRunAndAdvanceWithSavepointTx(db, input);
    },
    recordDeferredPeerFailure(input) {
      recordDeferredPeerFailureTx(db, input);
    },
    getBlindVisibilityContext(caseId: string): BlindVisibilityContext {
      const row = db.prepare(`SELECT state FROM cases WHERE id = ?`).get(caseId) as
        | { state: string }
        | undefined;
      return buildBlindVisibilityContext(db, caseId, row?.state ?? 'waiting');
    },
    checkRunEligibleForWorkerSource(runId: string): WorkerSourceEligibility {
      return checkRunEligibleForWorkerSource(db, runId);
    },
    isPostVisibleToWorker(ctx: BlindVisibilityContext, postId: number): boolean {
      return isPostVisibleToWorker(ctx, postId);
    },
    hasActiveDirectRunForSolicit(caseId: string, solicitPostId: number, excludeRunId?: string): boolean {
      return hasActiveDirectRunForSolicit(db, caseId, solicitPostId, excludeRunId);
    },
    queryRequest(requestId: string, viewer?: VisibilityViewer): RequestQueryView | null {
      return queryRequestRead(db, requestId, viewer);
    },
    queryRunStatus(runId: string, viewer?: VisibilityViewer): RunStatusView | null {
      return queryRunStatusRead(db, runId, viewer);
    },
    queryCaseStatus(caseId: string): CaseStatusView | null {
      return queryCaseStatusRead(db, caseId);
    },
    queryRunDetail(runId: string, viewer?: VisibilityViewer): RunDetailView | null {
      return queryRunDetailRead(db, runId, viewer);
    },
    queryCaseDetail(caseId: string, options?: CaseDetailReadOptions): CaseDetailView | null {
      return queryCaseDetailRead(db, caseId, options);
    },
    queryCaseDetailAllPosts(
      caseId: string,
      options?: { readonly viewer?: VisibilityViewer; readonly afterPostId?: number },
    ): CaseDetailView | null {
      return queryCaseDetailAllPostsRead(db, caseId, options);
    },
    queryWorkspace(workspaceId: string): WorkspaceView | null {
      return queryWorkspaceRead(db, workspaceId);
    },
    queryListRunsView(options?: QueryListRunsOptions) {
      return queryListRunsView(db, options);
    },
    queryCaseListView(options?: QueryCaseListOptions) {
      return queryCaseListView(db, options);
    },
    queryRunStatusView(runId: string, viewer?: VisibilityViewer) {
      return queryRunStatusView(db, runId, viewer);
    },
    queryRunDetailView(runId: string, viewer?: VisibilityViewer) {
      return queryRunDetailView(db, runId, viewer);
    },
    queryCaseStatusView(caseId: string): CaseStatusView | null {
      return queryCaseStatusView(db, caseId);
    },
    queryCaseDetailView(caseId: string, options?: CaseDetailReadOptions): CaseDetailView | null {
      return queryCaseDetailView(db, caseId, options);
    },
    queryProjectsView(options?: Parameters<typeof queryProjectsView>[1]) {
      return queryProjectsView(db, options);
    },
    queryArtifactView(input: QueryArtifactInput): QueryArtifactViewResult {
      return queryArtifactView(db, input);
    },
    queryRequestView(requestId: string, viewer?: VisibilityViewer): RequestQueryView | null {
      return queryRequestView(db, requestId, viewer);
    },
    queryReconcileTarget(runId: string, viewer?: VisibilityViewer) {
      return queryReconcileTargetRead(db, runId, viewer);
    },
    queryAllCaseReplies(caseId: string, viewer?: VisibilityViewer) {
      return queryAllCaseRepliesRead(db, caseId, viewer);
    },
    extractExplicitMemberSessionKey(
      caseId: string,
      memberId: string,
      memberIndex: number,
      rosterLength: number,
      adapter?: string,
    ) {
      return extractExplicitSessionKeyFromStartPost(db, caseId, memberId, memberIndex, rosterLength, adapter);
    },
    listRuns(options?: ListRunsOptions): KeysetPage<RunStatusView> {
      return listRunsRead(db, options);
    },
    listCases(options?: ListCasesOptions): KeysetPage<CaseStatusView> {
      return listCasesRead(db, options);
    },
    listBoard(options?: ListBoardOptions): ListBoardResult {
      return listBoardRead(db, options);
    },
    queryBoardRunDetail(runId, options) {
      return queryBoardRunDetailRead(db, runId, options);
    },
    queryBoardCaseDetail(caseId, options) {
      return queryBoardCaseDetailRead(db, caseId, options);
    },
    queryBoardArtifactSlice(input) {
      return queryBoardArtifactSliceRead(db, input);
    },
    listBoardWorkspaces() {
      return listBoardWorkspacesRead(db);
    },
    listProjects(): readonly ProjectSummaryView[] {
      return listProjectsRead(db);
    },
    getActivityCounts(): StoreActivityCountsPort {
      return getActivityCountsRead(db);
    },
    close(): void {
      db.close();
    },
  };
}
