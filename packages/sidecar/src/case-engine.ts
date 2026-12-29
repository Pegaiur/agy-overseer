// packages/sidecar/src/case-engine.ts — 多代理 Case 编排引擎（single / consult / review_loop / salon + 轮内 peer-mcp + 停稳控制）

import {
  ContractError, ERROR_CODES, isActiveRunStatus,
  type DriverRegistryPort, type DriverRunHandlePort, type DriverRunOutcomePort,
  type SidecarUnresolvedSettlementFault, type SignalsPort, type StoreCaseControlPortResult,
  type StoreRecoverPortResult, type StoreReleaseRunPortResult, type StoreSettlementPortResult,
  type StoreStartCasePortInput, type StoreStartCasePortResult, type WorktreeAttachment,
} from '@ovsr/protocol';
import type {
  CloseCaseInput, ReleaseRunInput, ResumeCaseInput, ResumeCaseResult,
  StartMultiCaseInput, StartMultiCaseResult, StoreHandle,
} from '@ovsr/store';
import { RunActivityTracker } from './activity-throttle.ts';
import { cleanupClosedEntityAgySessionDirs, sanitizeEngineLogText } from './agy-session-cleanup.ts';
import {
  buildLaunchRequestForStoredRun, buildReserveInputForResumePlan,
  findPreviousEffectiveFrozenDelivery, isStoredRunInReworkStage, settleMultiMemberRun,
} from './case-engine-multi.ts';
import {
  disposeEngineResources,
  executeStopOrchestration,
  runDeduplicatedStop,
  type InFlightStopEntry,
  type StopOrchestrationInput,
} from './case-engine-stop.ts';
import {
  deriveFallbackProjectName, resolveRunThreadTitle,
  type LaunchRunRequest, type StartSingleCaseLaunchMeta,
} from './dispatch-parse.ts';
import {
  finalizeRunDeliveryArtifacts, prepareRunBeforeDriverStart, type WorktreeManager,
} from './dispatch-context.ts';
import { buildDriverStartContext } from './driver-start-context.ts';
import {
  CancelledBeforeSendAbort, SHUTDOWN_SIGNAL_WAIT_MS, STOP_SETTLEMENT_WAIT_MS,
  buildSettlementSignalTasks, createFsArtifactWriter,
  flushStorePendingWakes, isValidDriverHandle, raceWithTimeout, writeDoneSignalSafe,
  type EngineActivityCounts, type EngineRuntimeCounts, type MultiSettlementExtras, type RunArtifactWriter,
} from './engine-helpers.ts';
import type { SidecarDiagnosticRecorder, SidecarDiagnosticsRing } from './diagnostics-ring.ts';
import { PeerInlineHub, type InlinePeerAskSuccessData, type PeerServerEndpoint } from './peer-inline.ts';
import { RunRuntimeState } from './run-runtime-state.ts';
import {
  UnresolvedSettlementFaultTracker,
  buildEarlyExitMultiOutcome,
  commitSingleEarlyExitWithGuard,
  commitSingleOutcomeWithGuard,
  type EarlyExitKind,
} from './settlement-guard.ts';

export type { EngineActivityCounts, EngineRuntimeCounts, RunArtifactWriter } from './engine-helpers.ts';
export type { LaunchRunRequest, StartSingleCaseLaunchMeta } from './dispatch-context.ts';
export type { PeerServerEndpoint } from './peer-inline.ts';
export type { StopOrchestrationInput } from './case-engine-stop.ts';

export interface CaseEngineOptions {
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly drivers: DriverRegistryPort;
  readonly signals: SignalsPort;
  readonly runsDir?: string;
  readonly worktreesDir?: string;
  readonly worktreeManager?: WorktreeManager;
  readonly artifactWriter?: RunArtifactWriter;
  readonly stopSettlementWaitMs?: number;
  readonly peerInlineWaitMs?: number;
  readonly runDeadlineMs?: number;
  readonly now?: () => number;
  readonly activityThrottleMs?: number;
  readonly activityKeepaliveMs?: number;
  readonly activityNow?: () => number;
  readonly diagnostics?: SidecarDiagnosticsRing;
  readonly settlementRetryBackoffMs?: number;
  /** 仅用于测试在指定运行结算时注入 SAVEPOINT 故障。 */
  readonly savepointErrorHook?: (runId: string) => (() => void) | undefined;
}

export class CaseEngine {
  readonly #instanceId: string;
  readonly #store: StoreHandle;
  readonly #drivers: DriverRegistryPort;
  readonly #signals: SignalsPort;
  readonly #runsDir?: string;
  readonly #worktreesDir?: string;
  readonly #worktreeManager?: WorktreeManager;
  readonly #artifactWriter?: RunArtifactWriter;
  readonly #stopSettlementWaitMs: number;
  readonly #runDeadlineMs?: number;
  readonly #now: () => number;
  readonly #diagnostics?: SidecarDiagnosticsRing;
  readonly #settlementRetryBackoffMs?: number;
  readonly #savepointErrorHook?: (runId: string) => (() => void) | undefined;
  readonly #peerInline: PeerInlineHub;
  readonly #activityTracker: RunActivityTracker;
  readonly #unresolvedFaults: UnresolvedSettlementFaultTracker;

  readonly #runtime = new RunRuntimeState();
  readonly #runQueues = new Map<string, Promise<void>>();
  readonly #activeStopExternalTrackers = new Map<Set<string>, ReadonlySet<string>>();
  readonly #inFlightStops = new Map<string, InFlightStopEntry>();
  readonly #pendingSignalPromises = new Set<Promise<unknown>>();
  readonly #pendingWakeFlushPromises = new Set<Promise<unknown>>();
  readonly #shutdownCancelledRunIds = new Set<string>();
  readonly #lateDisposePromises = new Set<Promise<unknown>>();
  readonly #pendingHandoverByCase = new Map<string, Set<string>>();
  #disposed = false;

  constructor(options: CaseEngineOptions) {
    this.#instanceId = options.instanceId;
    this.#store = options.store;
    this.#drivers = options.drivers;
    this.#signals = options.signals;
    this.#runsDir = options.runsDir;
    this.#worktreesDir = options.worktreesDir;
    this.#worktreeManager = options.worktreeManager;
    this.#artifactWriter =
      options.artifactWriter ??
      (options.runsDir ? createFsArtifactWriter(options.runsDir) : undefined);
    this.#stopSettlementWaitMs = options.stopSettlementWaitMs ?? STOP_SETTLEMENT_WAIT_MS;
    this.#runDeadlineMs = options.runDeadlineMs;
    this.#now = options.now ?? (() => Date.now());
    this.#diagnostics = options.diagnostics;
    this.#settlementRetryBackoffMs = options.settlementRetryBackoffMs;
    this.#savepointErrorHook = options.savepointErrorHook;
    this.#unresolvedFaults = new UnresolvedSettlementFaultTracker({ now: this.#now });
    this.#activityTracker = new RunActivityTracker({
      instanceId: this.#instanceId,
      store: this.#store,
      intervalMs: options.activityThrottleMs,
      keepaliveMs: options.activityKeepaliveMs,
      now: options.activityNow,
    });

    this.#peerInline = new PeerInlineHub({
      instanceId: this.#instanceId,
      store: this.#store,
      drivers: this.#drivers,
      defaultWaitMs: options.peerInlineWaitMs,
      now: this.#now,
      launchChildRun: ({ childRunId }) => this.launchStoredRun(childRunId),
      cancelChildRun: (childRunId, cause) => {
        this.#cancelRunDirectly(childRunId, cause);
      },
    });
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  get worktreesDir(): string | undefined {
    return this.#worktreesDir;
  }

  setPeerServerEndpoint(endpoint: PeerServerEndpoint): void {
    this.#peerInline?.setEndpoint(endpoint);
  }

  getPeerTokenForTest(parentRunId: string): string | null {
    return this.#peerInline?.getParentTokenForTest(parentRunId) ?? null;
  }

  async handleInlinePeerAsk(
    body: Record<string, unknown>,
    opts: { readonly isDraining: () => boolean; readonly signal?: AbortSignal },
  ): Promise<InlinePeerAskSuccessData> {
    if (!this.#peerInline) {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持轮内 peer-ask。');
    }
    return await this.#peerInline.handlePeerAsk(body, opts);
  }

  /** 排空全部在途轮内预检与等待请求并级联取消子 Run（幂等，供停机先于 httpHandle.close() 调用）。 */
  disposeInlinePeerAsks(): readonly string[] {
    const cancelled = this.#peerInline.disposeAll();
    for (const cid of cancelled) this.#shutdownCancelledRunIds.add(cid);
    return cancelled;
  }

  /** 同 Run 生命周期串行队列：保证同 Run 的状态推进与结算严格按序提交。 */
  #enqueueRunOp<T>(runId: string, op: () => Promise<T> | T): Promise<T> {
    const prev = this.#runQueues.get(runId) ?? Promise.resolve();
    let resolveNext!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveNext = resolve;
    });
    const tail = prev.then(() => gate);
    this.#runQueues.set(runId, tail);

    return prev.then(async () => {
      try {
        return await op();
      } finally {
        resolveNext();
        if (this.#runQueues.get(runId) === tail) {
          this.#runQueues.delete(runId);
        }
      }
    });
  }

  #assertRunEligibleToProceed(runId: string, caseId: string, segment: number): void {
    if (this.#disposed || this.#runtime.frozenRuns.has(runId)) {
      throw new CancelledBeforeSendAbort(`运行 ${runId} 已收到停止冻结，取消发送。`);
    }
    const run = this.#store.queryRunStatus(runId);
    if (!run) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`);
    if (run.instanceId !== this.#instanceId) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `运行 ${runId} 归属实例 ${run.instanceId}，当前实例 ${this.#instanceId} 拒绝推进。`);
    }
    if (run.status === 'stopping' || !isActiveRunStatus(run.status)) {
      throw new CancelledBeforeSendAbort(`运行 ${runId} 当前状态为 ${run.status}，终止发送。`);
    }
    const c = this.#store.queryCaseStatus(caseId);
    if (!c || c.state !== 'running' || c.segment !== segment) {
      throw new CancelledBeforeSendAbort(`Case ${caseId} 状态或段号已变化（state=${c?.state}, segment=${c?.segment}, expected=${segment}）。`);
    }
  }

  #markExternalStopRun(runId: string): void {
    this.#runtime.externalStopRuns.add(runId);
    for (const [blockedSet, targets] of this.#activeStopExternalTrackers.entries()) {
      if (targets.has(runId)) blockedSet.add(runId);
    }
  }

  #isAdapterExternal(adapterId: string): boolean {
    if (!this.#drivers.hasAdapter(adapterId)) return false;
    try {
      return this.#drivers.getAdapter(adapterId).capabilities.stop === 'external';
    } catch {
      return false;
    }
  }

  /** 父停级联中断轮内子 Run（脱离父队列，直接冻结并触发 handle.stop）。 */
  #cancelRunDirectly(runId: string, cause: string): void {
    this.#runtime.frozenRuns.add(runId);
    this.#runtime.frozenReasons.set(runId, cause);
    try {
      this.#store.markStopping({ runId, instanceId: this.#instanceId, reason: cause });
    } catch {
      // 忽略已终态
    }
    const handle = this.#runtime.activeHandles.get(runId);
    if (handle && handle.capabilities.stop !== 'external') {
      void this.#runtime.dispatchHandleStop(runId, handle, 'user_stop');
    }
  }

  recoverOnStartup(): StoreRecoverPortResult {
    return this.#store.recover({ instanceId: this.#instanceId });
  }

  readonly #recordDiagnostic: SidecarDiagnosticRecorder = (source, reason) => {
    this.#diagnostics?.record(source, reason);
  };

  flushPendingWakes(): Promise<{ readonly emitted: number; readonly failed: number }> {
    const task = flushStorePendingWakes(this.#store, this.#signals, this.#recordDiagnostic).finally(() => {
      this.#pendingWakeFlushPromises.delete(task);
    });
    this.#pendingWakeFlushPromises.add(task);
    return task;
  }

  #trackSignalEmission(promise: Promise<unknown>): void {
    this.#pendingSignalPromises.add(promise);
    void promise.finally(() => {
      this.#pendingSignalPromises.delete(promise);
    });
  }

  emitSegmentSignalAsync(waitId: string, caseId: string, status: 'standby' | 'completed'): void {
    const p = writeDoneSignalSafe(
      this.#signals,
      waitId,
      { v: 1, runId: caseId, status, endedAt: new Date().toISOString() },
      this.#recordDiagnostic,
    );
    this.#trackSignalEmission(p);
  }

  async #emitSettlementSignals(settled: StoreSettlementPortResult, segment: number): Promise<void> {
    const all = buildSettlementSignalTasks(this.#signals, settled, segment, this.#recordDiagnostic);
    this.#trackSignalEmission(all);
    await all;
  }

  launchStoredRun(runId: string, worktreeOverride?: WorktreeAttachment): boolean {
    const req = buildLaunchRequestForStoredRun({
      store: this.#store,
      runId,
      peerInline: this.#peerInline,
      worktreeOverride,
      injectSavepointError: this.#savepointErrorHook?.(runId),
      now: this.#now,
      runDeadlineMs: this.#runDeadlineMs,
    });
    if (!req) return false;
    void this.launchRun(req).catch(() => {
      this.#recordDiagnostic('case_engine', 'launch_run_rejected');
    });
    return true;
  }

  cleanupClosedEntityDirs(caseId: string): void {
    if (!this.#worktreesDir) return;
    try {
      cleanupClosedEntityAgySessionDirs({
        store: this.#store,
        caseId,
        worktreesDir: this.#worktreesDir,
        onCleanupError: () => this.#recordDiagnostic('case_cleanup', 'agy_session_cleanup_failed'),
      });
    } catch {
      this.#recordDiagnostic('case_cleanup', 'agy_session_cleanup_failed');
    }
  }

  startSingleCase(
    storeInput: StoreStartCasePortInput,
    launchMeta: StartSingleCaseLaunchMeta,
  ): StoreStartCasePortResult {
    const started = this.#store.startCase(storeInput);
    if (!started.replayed) {
      const threadTitle = launchMeta.threadTitle ?? resolveRunThreadTitle({
        caseTitle: storeInput.title, brief: storeInput.brief, caseId: started.caseId,
        template: 'single', memberId: 'm1', isBlindTurn: false,
      });
      const fallbackProjectName =
        launchMeta.fallbackProjectName ?? deriveFallbackProjectName(storeInput.projectRoot);
      void this.launchRun({
        ...launchMeta,
        ...(threadTitle ? { threadTitle } : {}),
        ...(fallbackProjectName ? { fallbackProjectName } : {}),
        runId: started.runId, caseId: started.caseId, segment: started.segment,
        memberId: 'm1', role: 'worker', adapter: storeInput.adapter,
        purpose: storeInput.purpose, access: storeInput.access, brief: storeInput.brief,
        sessionKey: storeInput.sessionKey, memoryKey: storeInput.memoryKey,
        entryPaths: launchMeta.entryPaths ?? storeInput.entryPaths,
        imagePaths: launchMeta.imagePaths ?? storeInput.imagePaths,
        scope: launchMeta.scope ?? storeInput.scope,
      }).catch(() => {
        this.#recordDiagnostic('case_engine', 'launch_run_rejected');
      });
    }
    return started;
  }

  /** 启动多成员模板（consult / review_loop / salon）并拉起全部初始 Run。 */
  startMultiMemberCase(
    input: StartMultiCaseInput,
    initialWorktree?: WorktreeAttachment,
  ): StartMultiCaseResult {
    const started = this.#store.startMultiMemberCase(input);
    if (!started.replayed) {
      for (const runId of started.runIds) {
        this.launchStoredRun(runId, initialWorktree);
      }
    }
    return started;
  }

  /** 恢复 Case：单事务原子执行控制帖、计划确认与后继 Run 预留（publish 零新 Run，其余按确认计划拉起）。 */
  resumeCase(input: ResumeCaseInput): ResumeCaseResult & { readonly runIds?: readonly string[] } {
    const resumed = this.#store.resumeCase({
      ...input,
      buildReserveInput: ({ caseId, segment, plan, directivePostId }) =>
        buildReserveInputForResumePlan({
          store: this.#store,
          instanceId: this.#instanceId,
          caseId,
          segment,
          plan,
          directivePostId,
          worktreesDir: this.#worktreesDir,
        }),
    });
    if (resumed.replayed) {
      return resumed;
    }
    if (resumed.plan.kind === 'publish') {
      this.emitSegmentSignalAsync(resumed.waitId, resumed.caseId, 'standby');
      return { ...resumed, runIds: [] };
    }
    const runIds = resumed.runIds ?? [];
    for (const runId of runIds) {
      this.launchStoredRun(runId);
    }
    return resumed;
  }

  launchRun(req: LaunchRunRequest): Promise<void> {
    const existing = this.#runtime.runTasks.get(req.runId);
    if (existing) return existing;

    const task = this.#executeRun(req).finally(() => {
      this.#runtime.cleanup(req.runId);
      this.#activityTracker.cleanup(req.runId);
      this.#peerInline?.cleanupParent(req.runId);
    });
    this.#runtime.runTasks.set(req.runId, task);
    return task;
  }

  async #executeRun(req: LaunchRunRequest): Promise<void> {
    const { runId, caseId, segment } = req;
    let runLifecycleClosed = false;

    try {
      let handle: DriverRunHandlePort | undefined;
      let resolvedWorktree: WorktreeAttachment | undefined;
      let earlyBlock: { readonly reason: string; readonly message: string } | null = null;
      let startAbort: {
        readonly kind: 'cancelled_before_send' | 'start_failure';
        readonly reason: string;
        readonly message: string;
      } | null = null;
      try {
        await this.#enqueueRunOp(runId, () => {
          this.#assertRunEligibleToProceed(runId, caseId, segment);
          if (req.sessionKey || req.memoryKey) {
            this.#store.reserveKeys({
              runId,
              instanceId: this.#instanceId,
              sessionKey: req.sessionKey,
              memoryKey: req.memoryKey,
            });
          }
        });

        const prep = await prepareRunBeforeDriverStart({
          req,
          instanceId: this.#instanceId,
          store: this.#store,
          drivers: this.#drivers,
          peerInline: this.#peerInline,
          runsDir: this.#runsDir,
          worktreesDir: this.#worktreesDir,
          worktreeManager: this.#worktreeManager,
          onAfterReuseAttach: async () => {
            await this.#enqueueRunOp(runId, () => {
              this.#assertRunEligibleToProceed(runId, caseId, segment);
            });
          },
        });
        if (!prep.ok) {
          earlyBlock = { reason: prep.reason, message: prep.message };
        } else {
          resolvedWorktree = prep.worktree;
          const context = buildDriverStartContext({
            req: prep.effectiveReq,
            instanceId: this.#instanceId,
            store: this.#store,
            runsDir: this.#runsDir,
            worktree: resolvedWorktree,
            preparedPrompt: prep.preparedPrompt,
            enqueueRunOp: (id, op) => this.#enqueueRunOp(id, op),
            assertEligible: (id, cid, seg) => this.#assertRunEligibleToProceed(id, cid, seg),
            onActivity: (text, message, kind, meta) => {
              if (runLifecycleClosed || !this.#runtime.runTasks.has(runId)) return;
              this.#activityTracker.record(runId, {
                text,
                message,
                kind,
                toolEvents: meta?.toolEvents,
                liveness: meta?.liveness,
              });
            },
            onAfterStarted: (id, startedText) => {
              if (runLifecycleClosed || !this.#runtime.runTasks.has(id)) return;
              this.#activityTracker.reconcileAfterStarted(id, startedText);
            },
          });

          const adapter = this.#drivers.getAdapter(req.adapter);
          const candidate = await adapter.start(context);
          if (!isValidDriverHandle(candidate)) {
            throw new ContractError(
              ERROR_CODES.INTERNAL_ERROR,
              `驱动 ${req.adapter} 未返回有效的运行句柄。`,
              { reason: 'adapter_start_error' },
            );
          }
          handle = candidate;
          if (this.#disposed) {
            if (handle.capabilities.stop !== 'external') {
              const p = this.#runtime.dispatchHandleStop(runId, handle, 'shutdown');
              this.#lateDisposePromises.add(p);
              void p.finally(() => this.#lateDisposePromises.delete(p));
            }
            return;
          }
          this.#runtime.activeHandles.set(runId, handle);
          if (handle.capabilities.stop === 'external') this.#markExternalStopRun(runId);
        }
      } catch (err) {
        startAbort =
          err instanceof CancelledBeforeSendAbort
            ? { kind: 'cancelled_before_send', reason: 'cancelled_before_send', message: err.message }
            : { kind: 'start_failure', reason: 'adapter_start_error', message: sanitizeEngineLogText(err) };
      }

      // 准备失败分支与启动异常分支独立隔离于外层 try/catch 之外，严禁被二次结算为 adapter_start_error
      if (earlyBlock) {
        await this.#settleEarlyExit(req, 'pre_start_blocked', earlyBlock.reason, earlyBlock.message);
        return;
      }
      if (startAbort) {
        await this.#settleEarlyExit(req, startAbort.kind, startAbort.reason, startAbort.message);
        return;
      }
      if (!handle) return;

      const currentAfterStart = this.#store.queryRunStatus(runId);
      if (
        currentAfterStart &&
        isActiveRunStatus(currentAfterStart.status) &&
        (this.#runtime.frozenRuns.has(runId) || currentAfterStart.status === 'stopping')
      ) {
        void this.#runtime.dispatchHandleStop(runId, handle, 'user_stop');
      }

      let outcome: DriverRunOutcomePort;
      try {
        outcome = await handle.wait();
      } catch (err) {
        await this.#settleEarlyExit(req, 'start_failure', 'adapter_wait_error', sanitizeEngineLogText(err));
        return;
      }

      await this.#settleOutcome(req, resolvedWorktree, outcome);
    } finally {
      runLifecycleClosed = true;
      await this.#runtime.detachHandleAndDrainActiveStop(runId);
    }
  }

  async #runMultiSettlement(
    req: LaunchRunRequest,
    outcome: DriverRunOutcomePort,
    extras?: MultiSettlementExtras,
  ): Promise<void> {
    await settleMultiMemberRun({
      req,
      instanceId: this.#instanceId,
      store: this.#store,
      drivers: this.#drivers,
      signals: this.#signals,
      peerInline: this.#peerInline,
      outcome,
      recordedStopEvidence: this.#runtime.stopEvidenceByRun.get(req.runId),
      stopError: this.#runtime.stopErrorsByRun.get(req.runId),
      artifactPath: extras?.artifactPath ?? null,
      artifactWriteFailed: extras?.artifactWriteFailed ?? false,
      artifactErrorMsg: extras?.artifactErrorMsg,
      freezeResult: extras?.freezeResult ?? null,
      reviewBasis: extras?.reviewBasis ?? null,
      rawReport: extras?.rawReport,
      fallbackToolEvents: extras?.fallbackToolEvents,
      fallbackLiveness: extras?.fallbackLiveness,
      worktreesDir: this.#worktreesDir,
      isStoppedDuringSettlement: () => this.#runtime.stoppedDuringSettlement.has(req.runId),
      isCaseStoppedOrFrozen: (id) => this.#runtime.frozenRuns.has(id),
      pendingHandoverByCase: this.#pendingHandoverByCase,
      onCaseClosed: (cid) => this.cleanupClosedEntityDirs(cid),
      enqueueRunOp: (id, op) => this.#enqueueRunOp(id, op),
      trackSignal: (p) => this.#trackSignalEmission(p),
      launchStoredRun: (id) => this.launchStoredRun(id),
      onDiagnostic: this.#recordDiagnostic,
      faultTracker: this.#unresolvedFaults,
      settlementRetryBackoffMs: this.#settlementRetryBackoffMs,
    });
  }

  #singleSettlementEnv(req: LaunchRunRequest) {
    return {
      runId: req.runId,
      caseId: req.caseId,
      segment: req.segment,
      instanceId: this.#instanceId,
      store: this.#store,
      signals: this.#signals,
      enqueueRunOp: <R>(id: string, op: () => Promise<R> | R) => this.#enqueueRunOp(id, op),
      retryBackoffMs: this.#settlementRetryBackoffMs,
      onDiagnostic: this.#recordDiagnostic,
      faultTracker: this.#unresolvedFaults,
      trackSignal: (p: Promise<unknown>) => this.#trackSignalEmission(p),
      onCaseClosed: (cid: string) => this.cleanupClosedEntityDirs(cid),
      emitCommittedSignals: (settled: StoreSettlementPortResult, seg: number) =>
        this.#emitSettlementSignals(settled, seg),
    };
  }

  async #settleEarlyExit(
    req: LaunchRunRequest,
    kind: EarlyExitKind,
    reason: string,
    message: string,
  ): Promise<void> {
    const safeMessage = sanitizeEngineLogText(message, 512) || reason;
    const lastActivity = this.#activityTracker.takeAndDispose(req.runId);
    await this.#runtime.detachHandleAndDrainActiveStop(req.runId);
    if (req.isMultiMember && this.#peerInline) {
      await this.#runMultiSettlement(req, buildEarlyExitMultiOutcome(kind, reason, safeMessage), {
        artifactPath: null,
        artifactWriteFailed: false,
        artifactErrorMsg: undefined,
        freezeResult: null,
        reviewBasis: null,
        rawReport: undefined,
        fallbackToolEvents: lastActivity?.toolEvents,
        fallbackLiveness: lastActivity?.liveness,
      });
      return;
    }
    await commitSingleEarlyExitWithGuard({
      ...this.#singleSettlementEnv(req),
      kind,
      reason,
      message,
      stopEvidence: this.#runtime.stopEvidenceByRun.get(req.runId) ?? null,
      stopError: this.#runtime.stopErrorsByRun.get(req.runId),
      lastToolEvents: lastActivity?.toolEvents,
      lastLiveness: lastActivity?.liveness,
    });
  }

  async #settleOutcome(
    req: LaunchRunRequest,
    worktree: WorktreeAttachment | undefined,
    outcome: DriverRunOutcomePort,
  ): Promise<void> {
    const { runId } = req;
    const lastActivity = this.#activityTracker.takeAndDispose(runId);
    this.#runtime.settlingRuns.add(runId);

    const pendingStopBeforeArtifact = this.#runtime.activeStopPromises.get(runId);
    if (pendingStopBeforeArtifact) await pendingStopBeforeArtifact;

    const rawReport =
      typeof outcome.reportText === 'string' && outcome.reportText.length > 0
        ? outcome.reportText
        : undefined;
    const preDeliveryRun = this.#store.queryRunStatus(runId);
    const isReworkStage =
      req.access === 'write' && worktree?.kind === 'worktree'
        ? isStoredRunInReworkStage(this.#store, req.caseId, runId)
        : false;
    const previousDelivery = isReworkStage
      ? findPreviousEffectiveFrozenDelivery(this.#store, req.caseId, runId)
      : null;

    const { artifactPath, artifactWriteFailed, artifactErrorMsg, freezeResult, reviewBasis } =
      await finalizeRunDeliveryArtifacts({
        runId,
        access: req.access,
        store: this.#store,
        current: preDeliveryRun,
        outcome,
        worktree,
        scope: req.scope,
        runsDir: this.#runsDir,
        worktreeManager: this.#worktreeManager,
        artifactWriter: this.#artifactWriter,
        rawReport,
        previousDelivery,
        requirePreviousDelivery: isReworkStage,
      });

    await this.#runtime.detachHandleAndDrainActiveStop(runId);

    if (req.isMultiMember && this.#peerInline) {
      await this.#runMultiSettlement(req, outcome, {
        artifactPath,
        artifactWriteFailed,
        artifactErrorMsg,
        freezeResult,
        reviewBasis,
        rawReport: typeof outcome.reportText === 'string' ? outcome.reportText : undefined,
        fallbackToolEvents: lastActivity?.toolEvents,
        fallbackLiveness: lastActivity?.liveness,
      });
      return;
    }

    await commitSingleOutcomeWithGuard({
      ...this.#singleSettlementEnv(req),
      outcome,
      recordedStopEvidence: this.#runtime.stopEvidenceByRun.get(runId),
      stopError: this.#runtime.stopErrorsByRun.get(runId),
      artifactPath,
      artifactWriteFailed,
      artifactErrorMsg,
      freezeResult,
      reviewBasis,
      rawReport,
      isStoppedDuringSettlement: () => this.#runtime.stoppedDuringSettlement.has(runId),
      fallbackToolEvents: lastActivity?.toolEvents,
      fallbackLiveness: lastActivity?.liveness,
    });
  }

  stop(input: StopOrchestrationInput): Promise<Readonly<Record<string, unknown>>> {
    return runDeduplicatedStop(input, this.#inFlightStops, () =>
      executeStopOrchestration(input, {
        instanceId: this.#instanceId,
        store: this.#store,
        peerInline: this.#peerInline,
        stopSettlementWaitMs: this.#stopSettlementWaitMs,
        runtime: this.#runtime,
        activeStopExternalTrackers: this.#activeStopExternalTrackers,
        isAdapterExternal: (adapterId) => this.#isAdapterExternal(adapterId),
      }),
    );
  }

  pauseCase(input: { readonly requestId: string; readonly caseId: string; readonly expectedRevision?: number; readonly reason?: string }): StoreCaseControlPortResult {
    const res = this.#store.pauseCase(input);
    if (!res.replayed) this.emitSegmentSignalAsync(res.waitId, res.caseId, 'standby');
    return res;
  }

  closeCase(input: CloseCaseInput): StoreCaseControlPortResult & {
    readonly acceptedVersion?: number | string;
    readonly reviewId?: number | string;
    readonly currentV?: number;
  } {
    const res = this.#store.closeCase(input);
    if (!res.replayed) {
      this.cleanupClosedEntityDirs(res.caseId);
      this.emitSegmentSignalAsync(res.waitId, res.caseId, 'completed');
    }
    return res;
  }

  hasActiveHandle(runId: string): boolean {
    return Boolean(runId && this.#runtime.activeHandles.has(runId));
  }

  getUnresolvedSettlementFaults(): readonly SidecarUnresolvedSettlementFault[] {
    return this.#unresolvedFaults.snapshot();
  }

  getRuntimeCounts(): EngineRuntimeCounts {
    const pc = this.#peerInline.getRuntimeCounts();
    return {
      activeHandles: this.#runtime.activeHandles.size,
      runTasks: this.#runtime.runTasks.size,
      runQueues: this.#runQueues.size,
      pendingHandovers: this.#pendingHandoverByCase.size,
      peerGrants: pc.grants,
      peerChildWaiters: pc.childWaiters,
      peerChildToParent: pc.childToParent,
    };
  }

  releaseRun(input: ReleaseRunInput): StoreReleaseRunPortResult {
    return this.#store.releaseRun(input);
  }

  getActivityCounts(): EngineActivityCounts {
    const storeCounts = this.#store.getActivityCounts();
    return {
      activeRuns: Math.max(
        storeCounts.activeRuns,
        this.#runtime.runTasks.size,
        this.#runtime.activeHandles.size,
      ),
      activeCases: storeCounts.activeCases,
      waitingCases: storeCounts.waitingCases,
      inFlightTasks:
        this.#runtime.runTasks.size + this.#runQueues.size + this.#pendingWakeFlushPromises.size,
    };
  }

  async flushSignals(timeoutMs = SHUTDOWN_SIGNAL_WAIT_MS): Promise<void> {
    const pending = [...this.#pendingSignalPromises, ...this.#pendingWakeFlushPromises];
    if (pending.length > 0) await raceWithTimeout(pending, timeoutMs);
    try { this.#signals.prune(); } catch { this.#recordDiagnostic('signals', 'signals_prune_failed'); }
  }

  async disposeAll(): Promise<void> {
    this.#disposed = true;
    await disposeEngineResources({
      runtime: this.#runtime,
      shutdownCancelledRunIds: this.#shutdownCancelledRunIds,
      lateDisposePromises: this.#lateDisposePromises,
      activityTracker: this.#activityTracker,
      drivers: this.#drivers,
      disposeInlinePeerAsks: () => this.disposeInlinePeerAsks(),
    });
  }
}
