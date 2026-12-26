// packages/sidecar/src/case-engine.ts — 多代理 Case 编排引擎（single / consult / review_loop / salon + 轮内 peer-mcp + 停稳控制）

import {
  ContractError, ERROR_CODES, canonicalIntent, isActiveRunStatus,
  type DriverRegistryPort, type DriverRunHandlePort, type DriverRunOutcomePort,
  type SignalsPort, type StopEvidence, type StoreCaseControlPortResult, type StorePort,
  type StoreRecoverPortResult, type StoreReleaseRunPortResult, type StoreSettlementPortResult,
  type StoreStartCasePortInput, type StoreStartCasePortResult, type WorktreeAttachment,
} from '@ovsr/protocol';
import type {
  CloseCaseInput, ReleaseRunInput, ResumeCaseInput, ResumeCaseResult,
  StartMultiCaseInput, StartMultiCaseResult, StoreHandle,
} from '@ovsr/store';
import { RunActivityTracker } from './activity-throttle.ts';
import { cleanupClosedCaseAgySessionDirs, sanitizeEngineLogText } from './agy-session-cleanup.ts';
import {
  buildLaunchRequestForStoredRun, buildReserveInputForResumePlan,
  findPreviousEffectiveFrozenDelivery, settleMultiMemberRun,
} from './case-engine-multi.ts';
import { executeStopOrchestration, type StopOrchestrationInput } from './case-engine-stop.ts';
import {
  deriveFallbackProjectName, resolveRunThreadTitle,
  type LaunchRunRequest, type StartSingleCaseLaunchMeta,
} from './dispatch-parse.ts';
import {
  finalizeRunDeliveryArtifacts, prepareRunBeforeDriverStart, type WorktreeManager,
} from './dispatch-context.ts';
import {
  CancelledBeforeSendAbort, REPORT_PREVIEW_LIMIT, SHUTDOWN_SIGNAL_WAIT_MS,
  STOP_SETTLEMENT_WAIT_MS, SUMMARY_PREVIEW_LIMIT,
  buildDriverStartContext, buildEarlyExitSettlementInput, buildOutcomeSettlementInput,
  buildSettlementSignalTasks, createFsArtifactWriter,
  flushStorePendingWakes, isValidDriverHandle, mergeStopEvidence, raceWithTimeout,
  sanitizeDiagnosticMessage, truncateText,
  type EngineActivityCounts, type EngineRuntimeCounts, type MultiSettlementExtras, type RunArtifactWriter,
} from './engine-helpers.ts';
import { PeerInlineHub, type InlinePeerAskSuccessData, type PeerServerEndpoint } from './peer-inline.ts';

export type { EngineActivityCounts, EngineRuntimeCounts, RunArtifactWriter } from './engine-helpers.ts';
export type { LaunchRunRequest, StartSingleCaseLaunchMeta } from './dispatch-context.ts';
export type { PeerServerEndpoint } from './peer-inline.ts';
export type { StopOrchestrationInput } from './case-engine-stop.ts';

export interface CaseEngineOptions {
  readonly instanceId: string;
  readonly store: StorePort;
  readonly drivers: DriverRegistryPort;
  readonly signals: SignalsPort;
  readonly runsDir?: string;
  readonly worktreesDir?: string;
  readonly worktreeManager?: WorktreeManager;
  readonly artifactWriter?: RunArtifactWriter;
  readonly stopSettlementWaitMs?: number;
  readonly peerInlineWaitMs?: number;
  readonly activityThrottleMs?: number;
  readonly activityNow?: () => number;
  /** 仅用于测试在指定运行结算时注入 SAVEPOINT 故障。 */
  readonly savepointErrorHook?: (runId: string) => (() => void) | undefined;
}

export class CaseEngine {
  readonly #instanceId: string;
  readonly #store: StorePort;
  readonly #drivers: DriverRegistryPort;
  readonly #signals: SignalsPort;
  readonly #runsDir?: string;
  readonly #worktreesDir?: string;
  readonly #worktreeManager?: WorktreeManager;
  readonly #artifactWriter?: RunArtifactWriter;
  readonly #stopSettlementWaitMs: number;
  readonly #savepointErrorHook?: (runId: string) => (() => void) | undefined;
  readonly #peerInline: PeerInlineHub | null;
  readonly #activityTracker: RunActivityTracker;

  readonly #runQueues = new Map<string, Promise<void>>();
  readonly #activeHandles = new Map<string, DriverRunHandlePort>();
  readonly #runTasks = new Map<string, Promise<void>>();
  readonly #frozenRuns = new Set<string>();
  readonly #frozenReasons = new Map<string, string>();
  readonly #activeStopPromises = new Map<string, Promise<StopEvidence | null>>();
  readonly #stopErrorsByRun = new Map<string, string>();
  readonly #stopEvidenceByRun = new Map<string, StopEvidence>();
  readonly #externalStopRuns = new Set<string>();
  readonly #activeStopExternalTrackers = new Map<Set<string>, ReadonlySet<string>>();
  readonly #settlingRuns = new Set<string>();
  readonly #stoppedDuringSettlement = new Set<string>();
  readonly #inFlightStops = new Map<
    string,
    { readonly intent: string; readonly promise: Promise<Readonly<Record<string, unknown>>> }
  >();
  readonly #pendingSignalPromises = new Set<Promise<unknown>>();
  readonly #pendingWakeFlushPromises = new Set<Promise<unknown>>();
  readonly #pendingHandoverByCase = new Map<string, Set<string>>();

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
    this.#savepointErrorHook = options.savepointErrorHook;
    this.#activityTracker = new RunActivityTracker({
      instanceId: this.#instanceId,
      store: this.#store,
      intervalMs: options.activityThrottleMs,
      now: options.activityNow,
    });

    const fullStore = options.store as Partial<StoreHandle>;
    this.#peerInline =
      typeof fullStore.reserveInlinePeerAsk === 'function'
        ? new PeerInlineHub({
            instanceId: this.#instanceId,
            store: fullStore as StoreHandle,
            drivers: this.#drivers,
            defaultWaitMs: options.peerInlineWaitMs,
            launchChildRun: ({ childRunId }) => this.#launchStoredRun(childRunId),
            cancelChildRun: (childRunId, cause) => {
              this.#cancelRunDirectly(childRunId, cause);
            },
          })
        : null;
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  setPeerServerEndpoint(endpoint: PeerServerEndpoint): void {
    this.#peerInline?.setEndpoint(endpoint);
  }

  getPeerTokenForTest(parentRunId: string): string | null {
    return this.#peerInline?.getParentTokenForTest(parentRunId) ?? null;
  }

  async handleInlinePeerAsk(
    body: Record<string, unknown>,
    opts: { readonly isDraining: () => boolean },
  ): Promise<InlinePeerAskSuccessData> {
    if (!this.#peerInline) {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持轮内 peer-ask。');
    }
    return await this.#peerInline.handlePeerAsk(body, opts);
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
    if (this.#frozenRuns.has(runId)) throw new CancelledBeforeSendAbort(`运行 ${runId} 已收到停止冻结，取消发送。`);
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

  #recordStopEvidence(runId: string, evidence: StopEvidence | null): void {
    if (!evidence) return;
    const merged = mergeStopEvidence(this.#stopEvidenceByRun.get(runId), evidence);
    if (merged) this.#stopEvidenceByRun.set(runId, merged);
  }

  #markExternalStopRun(runId: string): void {
    this.#externalStopRuns.add(runId);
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

  #dispatchHandleStop(
    runId: string,
    handle: DriverRunHandlePort,
    cause: string,
  ): Promise<StopEvidence | null> {
    if (handle.capabilities.stop === 'external') return Promise.resolve(null);
    const existing = this.#activeStopPromises.get(runId);
    if (existing) return existing;

    const p = (async (): Promise<StopEvidence | null> => {
      try {
        const evidence = await handle.stop(cause);
        this.#recordStopEvidence(runId, evidence);
        return evidence;
      } catch (err) {
        this.#stopErrorsByRun.set(runId, sanitizeDiagnosticMessage(err) ?? 'stop_failed');
        return null;
      }
    })();
    this.#activeStopPromises.set(runId, p);
    return p;
  }

  /** 父停级联中断轮内子 Run（脱离父队列，直接冻结并触发 handle.stop）。 */
  #cancelRunDirectly(runId: string, cause: string): void {
    this.#frozenRuns.add(runId);
    this.#frozenReasons.set(runId, cause);
    try {
      this.#store.markStopping({ runId, instanceId: this.#instanceId, reason: cause });
    } catch {
      // 忽略已终态
    }
    const handle = this.#activeHandles.get(runId);
    if (handle && handle.capabilities.stop !== 'external') {
      void this.#dispatchHandleStop(runId, handle, 'user_stop');
    }
  }

  recoverOnStartup(): StoreRecoverPortResult {
    return this.#store.recover({ instanceId: this.#instanceId });
  }

  flushPendingWakes(): Promise<{ readonly emitted: number; readonly failed: number }> {
    const task = flushStorePendingWakes(this.#store, this.#signals).finally(() => {
      this.#pendingWakeFlushPromises.delete(task);
    });
    this.#pendingWakeFlushPromises.add(task);
    return task;
  }

  async #detachHandleAndDrainActiveStop(runId: string): Promise<void> {
    this.#activeHandles.delete(runId);
    while (true) {
      const pending = this.#activeStopPromises.get(runId);
      if (!pending) break;
      await pending;
      if (this.#activeStopPromises.get(runId) === pending) break;
    }
  }

  #trackSignalEmission(promise: Promise<unknown>): void {
    this.#pendingSignalPromises.add(promise);
    void promise.finally(() => {
      this.#pendingSignalPromises.delete(promise);
    });
  }

  #emitSegmentSignalAsync(waitId: string, caseId: string, status: 'awaiting_human' | 'completed'): void {
    const p = this.#signals
      .writeDone(waitId, { v: 1, runId: caseId, status, endedAt: new Date().toISOString() })
      .catch(() => {});
    this.#trackSignalEmission(p);
  }

  async #emitSettlementSignals(settled: StoreSettlementPortResult, segment: number): Promise<void> {
    const all = buildSettlementSignalTasks(this.#signals, settled, segment);
    this.#trackSignalEmission(all);
    await all;
  }

  #launchStoredRun(runId: string, worktreeOverride?: WorktreeAttachment): boolean {
    if (!this.#peerInline) return false;
    const fullStore = this.#store as StoreHandle;
    const req = buildLaunchRequestForStoredRun({
      store: fullStore,
      runId,
      peerInline: this.#peerInline,
      worktreeOverride,
      injectSavepointError: this.#savepointErrorHook?.(runId),
    });
    if (!req) return false;
    void this.launchRun(req).catch(() => {});
    return true;
  }

  #cleanupClosedCaseDirs(caseId: string): void {
    const fullStore = this.#store as Partial<StoreHandle>;
    if (!this.#worktreesDir || typeof fullStore.queryCaseDetail !== 'function') return;
    cleanupClosedCaseAgySessionDirs({
      store: fullStore as StoreHandle,
      caseId,
      worktreesDir: this.#worktreesDir,
    });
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
      }).catch(() => {});
    }
    return started;
  }

  /** 启动多成员模板（consult / review_loop / salon）并拉起全部初始 Run。 */
  startMultiMemberCase(
    input: StartMultiCaseInput,
    initialWorktree?: WorktreeAttachment,
  ): StartMultiCaseResult {
    const fullStore = this.#store as StoreHandle;
    const started = fullStore.startMultiMemberCase(input);
    if (!started.replayed) {
      for (const runId of started.runIds) {
        this.#launchStoredRun(runId, initialWorktree);
      }
    }
    return started;
  }

  /** 恢复 Case：单事务原子执行控制帖、计划确认与后继 Run 预留（publish 零新 Run，其余按确认计划拉起）。 */
  resumeCase(input: ResumeCaseInput): ResumeCaseResult & { readonly runIds?: readonly string[] } {
    const fullStore = this.#store as StoreHandle;
    const resumed = fullStore.resumeCase({
      ...input,
      buildReserveInput: ({ caseId, segment, plan }) =>
        buildReserveInputForResumePlan({
          store: fullStore,
          instanceId: this.#instanceId,
          caseId,
          segment,
          plan,
          message: input.message,
          worktreesDir: this.#worktreesDir,
        }),
    });
    if (resumed.replayed) {
      return resumed;
    }
    if (resumed.plan.kind === 'publish') {
      this.#emitSegmentSignalAsync(resumed.waitId, resumed.caseId, 'awaiting_human');
      return { ...resumed, runIds: [] };
    }
    const runIds = resumed.runIds ?? [];
    for (const runId of runIds) {
      this.#launchStoredRun(runId);
    }
    return resumed;
  }

  launchRun(req: LaunchRunRequest): Promise<void> {
    const existing = this.#runTasks.get(req.runId);
    if (existing) return existing;

    const task = this.#executeRun(req).finally(() => {
      this.#runTasks.delete(req.runId);
      this.#activeHandles.delete(req.runId);
      this.#settlingRuns.delete(req.runId);
      this.#frozenRuns.delete(req.runId);
      this.#frozenReasons.delete(req.runId);
      this.#activeStopPromises.delete(req.runId);
      this.#stopErrorsByRun.delete(req.runId);
      this.#stopEvidenceByRun.delete(req.runId);
      this.#externalStopRuns.delete(req.runId);
      this.#stoppedDuringSettlement.delete(req.runId);
      this.#activityTracker.cleanup(req.runId);
      this.#peerInline?.cleanupParent(req.runId);
    });
    this.#runTasks.set(req.runId, task);
    return task;
  }

  async #executeRun(req: LaunchRunRequest): Promise<void> {
    const { runId, caseId, segment } = req;
    let runLifecycleClosed = false;

    try {
      let handle: DriverRunHandlePort;
      let resolvedWorktree: WorktreeAttachment | undefined;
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
          await this.#settleEarlyExit(req, 'pre_start_blocked', prep.reason, prep.message);
          return;
        }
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
            if (runLifecycleClosed || !this.#runTasks.has(runId)) return;
            this.#activityTracker.record(runId, { text, message, kind, toolEvents: meta?.toolEvents });
          },
          onAfterStarted: (id, startedText) => {
            if (runLifecycleClosed || !this.#runTasks.has(id)) return;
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
        this.#activeHandles.set(runId, handle);
        if (handle.capabilities.stop === 'external') this.#markExternalStopRun(runId);
      } catch (err) {
        if (err instanceof CancelledBeforeSendAbort) {
          await this.#settleEarlyExit(req, 'cancelled_before_send', 'cancelled_before_send', err.message);
        } else {
          await this.#settleEarlyExit(req, 'start_failure', 'adapter_start_error', sanitizeEngineLogText(err));
        }
        return;
      }

      const currentAfterStart = this.#store.queryRunStatus(runId);
      if (
        currentAfterStart &&
        isActiveRunStatus(currentAfterStart.status) &&
        (this.#frozenRuns.has(runId) || currentAfterStart.status === 'stopping')
      ) {
        void this.#dispatchHandleStop(runId, handle, 'user_stop');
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
      await this.#detachHandleAndDrainActiveStop(runId);
    }
  }

  async #runMultiSettlement(
    req: LaunchRunRequest,
    outcome: DriverRunOutcomePort,
    extras?: MultiSettlementExtras,
  ): Promise<void> {
    if (!this.#peerInline) return;
    await settleMultiMemberRun({
      req,
      instanceId: this.#instanceId,
      store: this.#store as StoreHandle,
      drivers: this.#drivers,
      signals: this.#signals,
      peerInline: this.#peerInline,
      outcome,
      recordedStopEvidence: this.#stopEvidenceByRun.get(req.runId),
      stopError: this.#stopErrorsByRun.get(req.runId),
      artifactPath: extras?.artifactPath ?? null,
      artifactWriteFailed: extras?.artifactWriteFailed ?? false,
      artifactErrorMsg: extras?.artifactErrorMsg,
      freezeResult: extras?.freezeResult ?? null,
      reviewBasis: extras?.reviewBasis ?? null,
      rawReport: extras?.rawReport,
      fallbackToolEvents: extras?.fallbackToolEvents,
      worktreesDir: this.#worktreesDir,
      stoppedDuringSettlement: this.#stoppedDuringSettlement.has(req.runId),
      isCaseStoppedOrFrozen: (id) => this.#frozenRuns.has(id),
      pendingHandoverByCase: this.#pendingHandoverByCase,
      onCaseClosed: (cid) => this.#cleanupClosedCaseDirs(cid),
      enqueueRunOp: (id, op) => this.#enqueueRunOp(id, op),
      trackSignal: (p) => this.#trackSignalEmission(p),
      launchStoredRun: (id) => this.#launchStoredRun(id),
    });
  }

  async #settleEarlyExit(
    req: LaunchRunRequest,
    kind: 'cancelled_before_send' | 'start_failure' | 'pre_start_blocked',
    reason: string,
    message: string,
  ): Promise<void> {
    const safeMessage = sanitizeEngineLogText(message, 512) || reason;
    const lastActivity = this.#activityTracker.takeAndDispose(req.runId);
    await this.#detachHandleAndDrainActiveStop(req.runId);
    if (req.isMultiMember && this.#peerInline) {
      const outcome: DriverRunOutcomePort =
        kind === 'cancelled_before_send'
          ? { status: 'cancelled', reason: 'cancelled_before_send', summary: safeMessage, message: safeMessage }
          : kind === 'pre_start_blocked'
            ? { status: 'blocked', reason, summary: safeMessage, message: safeMessage, preStartBlocked: true }
            : { status: 'unknown', reason, summary: safeMessage, message: safeMessage };
      await this.#runMultiSettlement(req, outcome, {
        artifactPath: null,
        artifactWriteFailed: false,
        artifactErrorMsg: undefined,
        freezeResult: null,
        reviewBasis: null,
        rawReport: undefined,
        fallbackToolEvents: lastActivity?.toolEvents,
      });
      return;
    }

    const settled = await this.#enqueueRunOp(req.runId, () => {
      const current = this.#store.queryRunStatus(req.runId);
      if (!current || !isActiveRunStatus(current.status)) return null;
      return this.#store.commitRunSettlementAndAdvance(
        buildEarlyExitSettlementInput({
          runId: req.runId,
          instanceId: this.#instanceId,
          current,
          kind,
          reason,
          message,
          stopEvidence: this.#stopEvidenceByRun.get(req.runId) ?? null,
          stopError: this.#stopErrorsByRun.get(req.runId),
          lastToolEvents: lastActivity?.toolEvents,
        }),
      );
    });
    if (settled) {
      if (settled.caseState === 'closed') this.#cleanupClosedCaseDirs(settled.caseId);
      await this.#emitSettlementSignals(settled, req.segment);
    }
  }

  async #settleOutcome(
    req: LaunchRunRequest,
    worktree: WorktreeAttachment | undefined,
    outcome: DriverRunOutcomePort,
  ): Promise<void> {
    const { runId, segment } = req;
    const lastActivity = this.#activityTracker.takeAndDispose(runId);
    this.#settlingRuns.add(runId);

    const pendingStopBeforeArtifact = this.#activeStopPromises.get(runId);
    if (pendingStopBeforeArtifact) await pendingStopBeforeArtifact;

    const rawReport =
      typeof outcome.reportText === 'string' && outcome.reportText.length > 0
        ? outcome.reportText
        : undefined;
    const preDeliveryRun = this.#store.queryRunStatus(runId);
    const previousDelivery =
      req.purpose === 'rework' && worktree?.kind === 'worktree'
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
      });

    await this.#detachHandleAndDrainActiveStop(runId);

    if (req.isMultiMember && this.#peerInline) {
      await this.#runMultiSettlement(req, outcome, {
        artifactPath,
        artifactWriteFailed,
        artifactErrorMsg,
        freezeResult,
        reviewBasis,
        rawReport: typeof outcome.reportText === 'string' ? outcome.reportText : undefined,
        fallbackToolEvents: lastActivity?.toolEvents,
      });
      return;
    }

    const summary = truncateText(outcome.summary ?? rawReport, SUMMARY_PREVIEW_LIMIT);
    const preview = truncateText(outcome.preview ?? rawReport ?? outcome.summary, REPORT_PREVIEW_LIMIT);

    const settled = await this.#enqueueRunOp(runId, () => {
      const current = this.#store.queryRunStatus(runId);
      if (!current || !isActiveRunStatus(current.status)) return null;

      return this.#store.commitRunSettlementAndAdvance(
        buildOutcomeSettlementInput({
          runId,
          instanceId: this.#instanceId,
          current,
          outcome,
          recordedStopEvidence: this.#stopEvidenceByRun.get(runId),
          stopError: this.#stopErrorsByRun.get(runId),
          artifactPath,
          artifactWriteFailed,
          artifactErrorMsg,
          freezeResult,
          reviewBasis,
          summary,
          preview,
          rawReport: typeof outcome.reportText === 'string' ? outcome.reportText : undefined,
          stoppedDuringSettlement: this.#stoppedDuringSettlement.has(runId),
          fallbackToolEvents: lastActivity?.toolEvents,
        }),
      );
    });

    if (settled) {
      if (settled.caseState === 'closed') this.#cleanupClosedCaseDirs(settled.caseId);
      await this.#emitSettlementSignals(settled, segment);
    }
  }

  stop(input: StopOrchestrationInput): Promise<Readonly<Record<string, unknown>>> {
    const intent = canonicalIntent({
      action: 'stop',
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.caseId ? { caseId: input.caseId } : {}),
    });
    const existing = this.#inFlightStops.get(input.requestId);
    if (existing) {
      if (existing.intent !== intent) {
        return Promise.reject(
          new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${input.requestId} 已在途但 stop 意图不一致。`, {
            reason: 'idempotency_mismatch',
            details: { requestId: input.requestId },
          }),
        );
      }
      return existing.promise;
    }

    const task = this.#executeStop(input).finally(() => {
      if (this.#inFlightStops.get(input.requestId)?.promise === task) this.#inFlightStops.delete(input.requestId);
    });
    this.#inFlightStops.set(input.requestId, { intent, promise: task });
    return task;
  }

  async #executeStop(input: StopOrchestrationInput): Promise<Readonly<Record<string, unknown>>> {
    return await executeStopOrchestration(input, {
      instanceId: this.#instanceId,
      store: this.#store,
      peerInline: this.#peerInline,
      stopSettlementWaitMs: this.#stopSettlementWaitMs,
      externalStopRuns: this.#externalStopRuns,
      activeStopExternalTrackers: this.#activeStopExternalTrackers,
      frozenRuns: this.#frozenRuns,
      frozenReasons: this.#frozenReasons,
      settlingRuns: this.#settlingRuns,
      stoppedDuringSettlement: this.#stoppedDuringSettlement,
      activeHandles: this.#activeHandles,
      runTasks: this.#runTasks,
      isAdapterExternal: (adapterId) => this.#isAdapterExternal(adapterId),
      dispatchHandleStop: (runId, handle, cause) => this.#dispatchHandleStop(runId, handle, cause),
      getRecordedStopEvidence: (runId) => this.#stopEvidenceByRun.get(runId),
    });
  }

  pauseCase(input: { readonly requestId: string; readonly caseId: string; readonly expectedRevision?: number; readonly reason?: string }): StoreCaseControlPortResult {
    const res = this.#store.pauseCase(input);
    if (!res.replayed) this.#emitSegmentSignalAsync(res.waitId, res.caseId, 'awaiting_human');
    return res;
  }

  closeCase(input: CloseCaseInput): StoreCaseControlPortResult & {
    readonly acceptedVersion?: number | string;
    readonly reviewId?: number | string;
    readonly currentV?: number;
  } {
    const res = (this.#store as StoreHandle).closeCase(input);
    if (!res.replayed) {
      this.#cleanupClosedCaseDirs(res.caseId);
      this.#emitSegmentSignalAsync(res.waitId, res.caseId, 'completed');
    }
    return res;
  }

  hasActiveHandle(runId: string): boolean {
    return Boolean(runId && this.#activeHandles.has(runId));
  }

  getRuntimeCounts(): EngineRuntimeCounts {
    const pc = this.#peerInline?.getRuntimeCounts() ?? { grants: 0, childWaiters: 0, childToParent: 0 };
    return {
      activeHandles: this.#activeHandles.size,
      runTasks: this.#runTasks.size,
      runQueues: this.#runQueues.size,
      pendingHandovers: this.#pendingHandoverByCase.size,
      peerGrants: pc.grants,
      peerChildWaiters: pc.childWaiters,
      peerChildToParent: pc.childToParent,
    };
  }

  releaseRun(input: ReleaseRunInput): StoreReleaseRunPortResult {
    return (this.#store as StoreHandle).releaseRun(input);
  }

  getActivityCounts(): EngineActivityCounts {
    const storeCounts = this.#store.getActivityCounts();
    return {
      activeRuns: Math.max(storeCounts.activeRuns, this.#runTasks.size, this.#activeHandles.size),
      activeCases: storeCounts.activeCases,
      waitingCases: storeCounts.waitingCases,
      inFlightTasks: this.#runTasks.size + this.#runQueues.size + this.#pendingWakeFlushPromises.size,
    };
  }

  async flushSignals(timeoutMs = SHUTDOWN_SIGNAL_WAIT_MS): Promise<void> {
    const pending = [...this.#pendingSignalPromises, ...this.#pendingWakeFlushPromises];
    if (pending.length > 0) await raceWithTimeout(pending, timeoutMs);
    try { this.#signals.prune(); } catch { /* 忽略清理异常 */ }
  }

  async disposeAll(): Promise<void> {
    this.#activityTracker.disposeAll();
    await this.#drivers.disposeAll();
  }
}
