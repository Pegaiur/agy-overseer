// packages/sidecar/src/case-engine.ts — Single-Case 编排引擎（基于 @ovsr/protocol Port 接口，支持纯内存单测）

import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  isActiveRunStatus,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type SignalsPort,
  type StopEvidence,
  type StoreCaseControlPortResult,
  type StorePort,
  type StoreRecoverPortResult,
  type StoreReleaseRunPortResult,
  type StoreSettlementPortResult,
  type StoreStartCasePortInput,
  type StoreStartCasePortResult,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import {
  finalizeRunDeliveryArtifacts,
  prepareRunBeforeDriverStart,
  type LaunchRunRequest,
  type StartSingleCaseLaunchMeta,
  type WorktreeManager,
} from './dispatch-context.ts';
import {
  CancelledBeforeSendAbort,
  REPORT_PREVIEW_LIMIT,
  SHUTDOWN_SIGNAL_WAIT_MS,
  STOP_SETTLEMENT_WAIT_MS,
  SUMMARY_PREVIEW_LIMIT,
  buildDriverStartContext,
  buildFinalStopReceipt,
  buildOutcomeSettlementInput,
  buildSettlementSignalTasks,
  createFsArtifactWriter,
  flushStorePendingWakes,
  isValidDriverHandle,
  mergeStopEvidence,
  raceWithTimeout,
  truncateText,
  type RunArtifactWriter,
} from './engine-helpers.ts';

export type { RunArtifactWriter } from './engine-helpers.ts';
export type { LaunchRunRequest, StartSingleCaseLaunchMeta } from './dispatch-context.ts';

export interface CaseEngineOptions {
  readonly instanceId: string;
  readonly store: StorePort;
  readonly drivers: DriverRegistryPort;
  readonly signals: SignalsPort;
  readonly runsDir?: string;
  readonly worktreeManager?: WorktreeManager;
  readonly artifactWriter?: RunArtifactWriter;
  readonly stopSettlementWaitMs?: number;
}

export interface StopOrchestrationInput {
  readonly requestId: string;
  readonly runId?: string;
  readonly caseId?: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
}

export interface EngineActivityCounts {
  readonly activeRuns: number;
  readonly activeCases: number;
  readonly waitingCases: number;
  readonly inFlightTasks: number;
}

export class CaseEngine {
  readonly #instanceId: string;
  readonly #store: StorePort;
  readonly #drivers: DriverRegistryPort;
  readonly #signals: SignalsPort;
  readonly #runsDir?: string;
  readonly #worktreeManager?: WorktreeManager;
  readonly #artifactWriter?: RunArtifactWriter;
  readonly #stopSettlementWaitMs: number;

  readonly #runQueues = new Map<string, Promise<void>>();
  readonly #activeHandles = new Map<string, DriverRunHandlePort>();
  readonly #runTasks = new Map<string, Promise<void>>();
  readonly #frozenRuns = new Set<string>();
  readonly #frozenReasons = new Map<string, string>();
  readonly #activeStopPromises = new Map<string, Promise<StopEvidence | null>>();
  readonly #stopFailedRuns = new Set<string>();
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

  constructor(options: CaseEngineOptions) {
    this.#instanceId = options.instanceId;
    this.#store = options.store;
    this.#drivers = options.drivers;
    this.#signals = options.signals;
    this.#runsDir = options.runsDir;
    this.#worktreeManager = options.worktreeManager;
    this.#artifactWriter =
      options.artifactWriter ??
      (options.runsDir ? createFsArtifactWriter(options.runsDir) : undefined);
    this.#stopSettlementWaitMs = options.stopSettlementWaitMs ?? STOP_SETTLEMENT_WAIT_MS;
  }

  get instanceId(): string {
    return this.#instanceId;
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

  /** 启动前与 beforeSend 统一防漂移核验。 */
  #assertRunEligibleToProceed(runId: string, caseId: string, segment: number): void {
    if (this.#frozenRuns.has(runId)) {
      throw new CancelledBeforeSendAbort(`运行 ${runId} 已收到停止冻结，取消发送。`);
    }
    const run = this.#store.queryRunStatus(runId);
    if (!run) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`);
    }
    if (run.instanceId !== this.#instanceId) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `运行 ${runId} 归属实例 ${run.instanceId}，当前实例 ${this.#instanceId} 拒绝推进。`,
      );
    }
    if (run.status === 'stopping' || !isActiveRunStatus(run.status)) {
      throw new CancelledBeforeSendAbort(`运行 ${runId} 当前状态为 ${run.status}，终止发送。`);
    }
    const c = this.#store.queryCaseStatus(caseId);
    if (!c || c.state !== 'running' || c.segment !== segment) {
      throw new CancelledBeforeSendAbort(
        `Case ${caseId} 状态或段号已变化（state=${c?.state}, segment=${c?.segment}, expected=${segment}）。`,
      );
    }
  }

  #recordStopEvidence(runId: string, evidence: StopEvidence | null): void {
    if (!evidence) return;
    const prev = this.#stopEvidenceByRun.get(runId);
    const merged = mergeStopEvidence(prev, evidence);
    if (merged) {
      this.#stopEvidenceByRun.set(runId, merged);
    }
  }

  /** 记录不具备本地停止能力（external）的 Run，并同步通知全部在途 stop 追踪集（覆盖启动窗口延迟返回句柄）。 */
  #markExternalStopRun(runId: string): void {
    this.#externalStopRuns.add(runId);
    for (const [blockedSet, targets] of this.#activeStopExternalTrackers.entries()) {
      if (targets.has(runId)) {
        blockedSet.add(runId);
      }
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

  /** 幂等调用 handle.stop() 并通过共享 Promise 供结算前归并 6 键停稳证据。 */
  #dispatchHandleStop(
    runId: string,
    handle: DriverRunHandlePort,
    cause: string,
  ): Promise<StopEvidence | null> {
    if (handle.capabilities.stop === 'external') {
      return Promise.resolve(null);
    }
    const existing = this.#activeStopPromises.get(runId);
    if (existing) return existing;

    const p = (async (): Promise<StopEvidence | null> => {
      try {
        const evidence = await handle.stop(cause);
        this.#recordStopEvidence(runId, evidence);
        return evidence;
      } catch {
        this.#stopFailedRuns.add(runId);
        return null;
      }
    })();
    this.#activeStopPromises.set(runId, p);
    return p;
  }

  recoverOnStartup(): StoreRecoverPortResult {
    return this.#store.recover({ instanceId: this.#instanceId });
  }

  /** 对外发布 HTTP IPC 后补发全部未清除 pendingWakes，仅发射成功项才调 clearPendingWakes 清除，并计入排空与关停等待。 */
  flushPendingWakes(): Promise<{ readonly emitted: number; readonly failed: number }> {
    const task = flushStorePendingWakes(this.#store, this.#signals).finally(() => {
      this.#pendingWakeFlushPromises.delete(task);
    });
    this.#pendingWakeFlushPromises.add(task);
    return task;
  }

  /**
   * 关闭后续新 handle.stop() 窗口并循环排空在途 stop Promise：
   * 先同步摘除 #activeHandles，再循环等待当前 #activeStopPromises.get(runId) 彻底收敛，
   * 确保结算前停稳证据已完全归并、且清理 #stopEvidenceByRun 后不会再发生滞后写回泄漏。
   */
  async #detachHandleAndDrainActiveStop(runId: string): Promise<void> {
    this.#activeHandles.delete(runId);
    while (true) {
      const pending = this.#activeStopPromises.get(runId);
      if (!pending) break;
      await pending;
      if (this.#activeStopPromises.get(runId) === pending) {
        break;
      }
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
      .writeDone(waitId, {
        v: 1,
        runId: caseId,
        status,
        endedAt: new Date().toISOString(),
      })
      .catch(() => {});
    this.#trackSignalEmission(p);
  }

  async #emitSettlementSignals(
    settled: StoreSettlementPortResult,
    segment: number,
  ): Promise<void> {
    const all = buildSettlementSignalTasks(this.#signals, settled, segment);
    this.#trackSignalEmission(all);
    await all;
  }

  startSingleCase(
    storeInput: StoreStartCasePortInput,
    launchMeta: StartSingleCaseLaunchMeta,
  ): StoreStartCasePortResult {
    const started = this.#store.startCase(storeInput);
    if (!started.replayed) {
      void this.launchRun({
        ...launchMeta,
        runId: started.runId,
        caseId: started.caseId,
        segment: started.segment,
        memberId: 'm1',
        role: 'worker',
        adapter: storeInput.adapter,
        purpose: storeInput.purpose,
        access: storeInput.access,
        brief: storeInput.brief,
        sessionKey: storeInput.sessionKey,
        memoryKey: storeInput.memoryKey,
        entryPaths: launchMeta.entryPaths ?? storeInput.entryPaths,
        imagePaths: launchMeta.imagePaths ?? storeInput.imagePaths,
        scope: launchMeta.scope ?? storeInput.scope,
      }).catch(() => {
        // 兜底防 UnhandledPromiseRejection（内部已按 unknown/adapter_start_error 结算）
      });
    }
    return started;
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
      this.#stopFailedRuns.delete(req.runId);
      this.#stopEvidenceByRun.delete(req.runId);
      this.#externalStopRuns.delete(req.runId);
      this.#stoppedDuringSettlement.delete(req.runId);
    });
    this.#runTasks.set(req.runId, task);
    return task;
  }

  async #executeRun(req: LaunchRunRequest): Promise<void> {
    const { runId, caseId, segment } = req;

    try {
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
      } catch (err) {
        if (err instanceof CancelledBeforeSendAbort) {
          await this.#settleCancelledBeforeSend(runId, segment, err.message);
          return;
        }
        await this.#settleStartFailure(runId, segment, err);
        return;
      }

      // reuse 异步只读重挂（完成后复核 Case running & segment）+ 统一 prepareCaseContext 上下文装配
      let prep: Awaited<ReturnType<typeof prepareRunBeforeDriverStart>>;
      try {
        prep = await prepareRunBeforeDriverStart({
          req,
          store: this.#store,
          runsDir: this.#runsDir,
          worktreeManager: this.#worktreeManager,
          onAfterReuseAttach: async () => {
            await this.#enqueueRunOp(runId, () => {
              this.#assertRunEligibleToProceed(runId, caseId, segment);
            });
          },
        });
      } catch (err) {
        if (err instanceof CancelledBeforeSendAbort) {
          await this.#settleCancelledBeforeSend(runId, segment, err.message);
          return;
        }
        await this.#settleStartFailure(runId, segment, err);
        return;
      }
      if (!prep.ok) {
        await this.#settlePreStartBlocked(runId, segment, prep.reason, prep.message);
        return;
      }
      const resolvedWorktree = prep.worktree;
      const preparedPrompt = prep.preparedPrompt;

      const context = buildDriverStartContext({
        req,
        instanceId: this.#instanceId,
        store: this.#store,
        runsDir: this.#runsDir,
        worktree: resolvedWorktree,
        preparedPrompt,
        enqueueRunOp: (id, op) => this.#enqueueRunOp(id, op),
        assertEligible: (id, cid, seg) => this.#assertRunEligibleToProceed(id, cid, seg),
      });

      let handle: DriverRunHandlePort;
      try {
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
        if (handle.capabilities.stop === 'external') {
          this.#markExternalStopRun(runId);
        }
      } catch (err) {
        if (err instanceof CancelledBeforeSendAbort) {
          await this.#settleCancelledBeforeSend(runId, segment, err.message);
          return;
        }
        await this.#settleStartFailure(runId, segment, err);
        return;
      }

      // 启动窗口竞态防漏停：若 stop() 在 adapter.start() 返回句柄之前到达，此时立即补发 handle.stop('user_stop')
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
        await this.#settleStartFailure(runId, segment, err, 'adapter_wait_error');
        return;
      }

      await this.#settleOutcome(req, resolvedWorktree, outcome);
    } finally {
      // 兜底确保所有在途 handle.stop() 收敛后再进入 launchRun.finally 清理状态 Map，杜绝滞后写回泄漏
      await this.#detachHandleAndDrainActiveStop(runId);
    }
  }

  async #settleCancelledBeforeSend(
    runId: string,
    segment: number,
    message: string,
  ): Promise<void> {
    await this.#detachHandleAndDrainActiveStop(runId);
    const settled = await this.#enqueueRunOp(runId, () => {
      const current = this.#store.queryRunStatus(runId);
      if (!current || !isActiveRunStatus(current.status)) return null;
      const isBeforeSend = current.sendState === 'none';
      return this.#store.commitRunSettlementAndAdvance({
        runId,
        instanceId: this.#instanceId,
        status: 'cancelled',
        reason: isBeforeSend ? 'cancelled_before_send' : 'cancelled_after_send',
        refundBudget: isBeforeSend,
        stopEvidence: this.#stopEvidenceByRun.get(runId) ?? null,
        result: { summary: truncateText(message, SUMMARY_PREVIEW_LIMIT) },
        deliveryPayload: null,
      });
    });
    if (settled) {
      await this.#emitSettlementSignals(settled, segment);
    }
  }

  async #settleStartFailure(
    runId: string,
    segment: number,
    err: unknown,
    reason = 'adapter_start_error',
  ): Promise<void> {
    await this.#detachHandleAndDrainActiveStop(runId);
    const message = err instanceof Error ? err.message : String(err);
    const settled = await this.#enqueueRunOp(runId, () => {
      const current = this.#store.queryRunStatus(runId);
      if (!current || !isActiveRunStatus(current.status)) return null;
      return this.#store.commitRunSettlementAndAdvance({
        runId,
        instanceId: this.#instanceId,
        status: 'unknown',
        reason,
        refundBudget: false,
        stopEvidence: this.#stopEvidenceByRun.get(runId) ?? null,
        result: {
          summary: truncateText(message, SUMMARY_PREVIEW_LIMIT),
          error: truncateText(message, REPORT_PREVIEW_LIMIT),
        },
        deliveryPayload: null,
      });
    });
    if (settled) {
      await this.#emitSettlementSignals(settled, segment);
    }
  }

  async #settlePreStartBlocked(
    runId: string,
    segment: number,
    reason: string,
    message: string,
  ): Promise<void> {
    await this.#detachHandleAndDrainActiveStop(runId);
    const settled = await this.#enqueueRunOp(runId, () => {
      const current = this.#store.queryRunStatus(runId);
      if (!current || !isActiveRunStatus(current.status)) return null;
      const isBeforeSend = current.sendState === 'none';
      return this.#store.commitRunSettlementAndAdvance({
        runId,
        instanceId: this.#instanceId,
        status: 'blocked',
        reason,
        preStartBlocked: isBeforeSend,
        refundBudget: isBeforeSend,
        stopEvidence: this.#stopEvidenceByRun.get(runId) ?? null,
        result: {
          summary: truncateText(message, SUMMARY_PREVIEW_LIMIT),
          error: truncateText(message, REPORT_PREVIEW_LIMIT),
        },
        deliveryPayload: null,
      });
    });
    if (settled) {
      await this.#emitSettlementSignals(settled, segment);
    }
  }

  async #settleOutcome(
    req: LaunchRunRequest,
    worktree: WorktreeAttachment | undefined,
    outcome: DriverRunOutcomePort,
  ): Promise<void> {
    const { runId, segment } = req;
    this.#settlingRuns.add(runId);

    // 若本 Run 在进入写产物前已发起 handle.stop()，先等待其归并停稳证据
    const pendingStopBeforeArtifact = this.#activeStopPromises.get(runId);
    if (pendingStopBeforeArtifact) {
      await pendingStopBeforeArtifact;
    }

    const rawReport =
      typeof outcome.reportText === 'string' && outcome.reportText.length > 0
        ? outcome.reportText
        : undefined;
    const preDeliveryRun = this.#store.queryRunStatus(runId);
    const {
      artifactPath,
      artifactWriteFailed,
      artifactErrorMsg,
      freezeResult,
      reviewBasis,
    } = await finalizeRunDeliveryArtifacts({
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
    });

    // 写产物期间可能到达新的 stop()：先同步摘除句柄关闭新 stop 窗口，再循环排空全部在途 stop 证据
    await this.#detachHandleAndDrainActiveStop(runId);

    const summary = truncateText(outcome.summary ?? rawReport, SUMMARY_PREVIEW_LIMIT);
    const preview = truncateText(rawReport ?? outcome.summary, REPORT_PREVIEW_LIMIT);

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
          stopErrored: this.#stopFailedRuns.has(runId),
          artifactPath,
          artifactWriteFailed,
          artifactErrorMsg,
          freezeResult,
          reviewBasis,
          summary,
          preview,
          stoppedDuringSettlement: this.#stoppedDuringSettlement.has(runId),
        }),
      );
    });

    if (settled) {
      await this.#emitSettlementSignals(settled, segment);
    }
  }

  /** 两事务 stop 编排（含按 requestId + canonicalIntent 单飞防并发冲突绕过 + stopped/unresolved 严格互斥）。 */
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
          new ContractError(
            ERROR_CODES.REQUEST_CONFLICT,
            `request_id=${input.requestId} 已在途但 stop 意图不一致。`,
            { reason: 'idempotency_mismatch', details: { requestId: input.requestId } },
          ),
        );
      }
      return existing.promise;
    }

    const task = this.#executeStop(input).finally(() => {
      if (this.#inFlightStops.get(input.requestId)?.promise === task) {
        this.#inFlightStops.delete(input.requestId);
      }
    });
    this.#inFlightStops.set(input.requestId, { intent, promise: task });
    return task;
  }

  async #executeStop(input: StopOrchestrationInput): Promise<Readonly<Record<string, unknown>>> {
    const reserved = this.#store.reserveStopControl(input);
    if (reserved.replayed && !reserved.pending) {
      return reserved.receipt;
    }

    // 协议层停止首因固定为 'user_stop'，与用户自由文本 input.reason 物理隔离，防止误伤 ACP 取消仲裁与 endTurnReceived 锁存
    const stopCause = 'user_stop';
    const externalBlockedRuns = new Set<string>();
    const targetRunSet = new Set(reserved.targetRunIds);
    this.#activeStopExternalTrackers.set(externalBlockedRuns, targetRunSet);

    try {
      for (const targetRunId of reserved.targetRunIds) {
        const snap = this.#store.queryRunStatus(targetRunId);
        if (!snap) continue;
        if (this.#externalStopRuns.has(targetRunId) || this.#isAdapterExternal(snap.adapter)) {
          externalBlockedRuns.add(targetRunId);
        }
        if (snap.isUnresolvedUnknown || !isActiveRunStatus(snap.status)) {
          continue;
        }

        this.#frozenRuns.add(targetRunId);
        this.#frozenReasons.set(targetRunId, input.reason ?? 'stop_requested');
        if (this.#settlingRuns.has(targetRunId)) {
          this.#stoppedDuringSettlement.add(targetRunId);
        }

        try {
          this.#store.markStopping({
            runId: targetRunId,
            instanceId: this.#instanceId,
            reason: input.reason ?? 'stop_requested',
          });
        } catch {
          // 忽略竞态下已终态
        }

        const handle = this.#activeHandles.get(targetRunId);
        if (!handle) {
          // 启动窗口尚未返回句柄：已写入 #frozenRuns，handle 返回后若为 external 将经 #markExternalStopRun 同步至 externalBlockedRuns
          continue;
        }
        if (handle.capabilities.stop === 'external') {
          externalBlockedRuns.add(targetRunId);
          continue;
        }

        await this.#dispatchHandleStop(targetRunId, handle, stopCause);
      }

      // 最多等待在途结算 Promise 500ms
      const waitTasks: Array<Promise<void>> = [];
      for (const targetRunId of reserved.targetRunIds) {
        const task = this.#runTasks.get(targetRunId);
        if (task) waitTasks.push(task);
      }
      if (waitTasks.length > 0) {
        await raceWithTimeout(waitTasks, this.#stopSettlementWaitMs);
      }

      const finalReceipt = buildFinalStopReceipt({
        store: this.#store,
        requestId: input.requestId,
        caseId: reserved.caseId,
        targetRunIds: reserved.targetRunIds,
        fallbackRevision: reserved.revision,
        externalBlockedRuns,
        isAdapterExternal: (adapterId) => this.#isAdapterExternal(adapterId),
        getRecordedStopEvidence: (runId) => this.#stopEvidenceByRun.get(runId),
      });

      return this.#store.finalizeStopControl({
        postId: reserved.postId,
        requestId: input.requestId,
        receipt: finalReceipt,
      });
    } finally {
      this.#activeStopExternalTrackers.delete(externalBlockedRuns);
    }
  }

  pauseCase(input: {
    readonly requestId: string;
    readonly caseId: string;
    readonly expectedRevision?: number;
    readonly reason?: string;
  }): StoreCaseControlPortResult {
    const res = this.#store.pauseCase(input);
    if (!res.replayed) {
      this.#emitSegmentSignalAsync(res.waitId, res.caseId, 'awaiting_human');
    }
    return res;
  }

  closeCase(input: {
    readonly requestId: string;
    readonly caseId: string;
    readonly expectedRevision?: number;
    readonly reason?: string;
  }): StoreCaseControlPortResult {
    const res = this.#store.closeCase(input);
    if (!res.replayed) {
      this.#emitSegmentSignalAsync(res.waitId, res.caseId, 'completed');
    }
    return res;
  }

  releaseRun(input: {
    readonly requestId: string;
    readonly runId: string;
    readonly caseId?: string;
    readonly expectedRevision?: number;
    readonly confirmedStopped?: boolean;
    readonly reason?: string;
  }): StoreReleaseRunPortResult {
    return this.#store.releaseRun(input);
  }

  getActivityCounts(): EngineActivityCounts {
    const storeCounts = this.#store.getActivityCounts();
    return {
      activeRuns: Math.max(storeCounts.activeRuns, this.#runTasks.size, this.#activeHandles.size),
      activeCases: storeCounts.activeCases,
      waitingCases: storeCounts.waitingCases,
      inFlightTasks:
        this.#runTasks.size +
        this.#runQueues.size +
        this.#pendingWakeFlushPromises.size,
    };
  }

  async flushSignals(timeoutMs = SHUTDOWN_SIGNAL_WAIT_MS): Promise<void> {
    const pending = [...this.#pendingSignalPromises, ...this.#pendingWakeFlushPromises];
    if (pending.length > 0) {
      await raceWithTimeout(pending, timeoutMs);
    }
    try {
      this.#signals.prune();
    } catch {
      // 忽略清理异常
    }
  }

  async disposeAll(): Promise<void> {
    await this.#drivers.disposeAll();
  }
}
