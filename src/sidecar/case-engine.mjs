// 统一 Case 编排器引擎顶层门面（Sidecar 层）：
// 管理独立每 Run 串行生命周期队列 runQueues（轮内 ask_peer 绝不占用该队列）、
// 活跃句柄表、父子停止联动 stopCase/stopRun、startCase / controlCase / handlePeerAsk / recover / disposeAll。
import crypto from 'node:crypto';
import {
  buildCanonicalIntentForIdempotency,
  shouldDefaultCodexEphemeral,
} from '../shared/case.mjs';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  isActiveRunStatus,
  isEquivalentSessionKey,
  isProtocolStage,
  isTerminalRunStatus,
  isUnresolvedUnknownRun,
  raceWithTimeout,
  redactSensitiveText,
} from '../shared/primitives.mjs';
import { compileCasePlan, createExitFact, normalizeTurnContext } from '../shared/protocol.mjs';
import { resolveWorkspaceCheckoutMeta } from '../shared/workspace.mjs';
import { createCaseAdvancer } from './case-advance.mjs';
import { createCaseDispatcher, prepareControlReplayIntent, snapshotWorkersState } from './case-dispatch.mjs';
import { createCaseSettlement } from './case-settlement.mjs';
import { createPeerAskCoordinator } from './peer.mjs';
import {
  buildCodexPendingBinding,
  canSafelyCleanupMemberSessionDir,
  cleanupClosedCaseSessionDirs,
} from './session-reuse.mjs';

/**
 * 创建统一 Case 编排器引擎。
 */
export function createCaseEngine({
  store,
  driverRegistry,
  worktreeManager = null,
  contextBuilder = null,
  signals = null,
  runsDir = null,
  dataDir = null,
  instanceId,
  workersState = null,
  peerServerConfig = null,
  clock = () => Date.now(),
  defaultDeadlineMs = 1_800_000,
  peerAskTimeoutMs = 90_000,
}) {
  if (!store) throw new Error('[case-engine] 缺少 store 依赖。');
  if (!driverRegistry) throw new Error('[case-engine] 缺少 driverRegistry 依赖。');
  if (!instanceId || typeof instanceId !== 'string') {
    throw new Error('[case-engine] 缺少有效 instanceId。');
  }

  let activeInstanceId = instanceId;
  const runQueues = new Map(); // runId -> Promise chain tail（仅承载单 Run 生命周期事件）
  const handles = new Map(); // runId -> driver handle
  const handleDisposePromises = new WeakMap();
  const pendingHandleDisposes = new Set();
  const settlementTasks = new Set();
  const launchTasks = new Set();
  const deadlineByRunId = new Map(); // runId -> deadlineAt
  const childRunsByParent = new Map(); // parentRunId -> Set<childRunId>
  const stoppingRunIds = new Set(); // P1-9：同步冻结停止标记，阻断 stop 进行中新建子问询与在途交棒
  const pendingHandoverRunIds = new Set(); // P1-9：跟踪已完成但交棒准备尚未结束的父 Run
  const settlePromiseByRunId = new Map(); // runId -> Promise（供 stop 诚实等待短暂收尾核实终态）
  const stopSettleWaitMs = 500;
  let draining = false;
  let disposingCount = 0;

  function enqueueRunLifecycle(runId, fn) {
    const prev = runQueues.get(runId) || Promise.resolve();
    const task = prev.catch(() => {}).then(fn);
    const tail = task.catch(() => {}).finally(() => {
      if (runQueues.get(runId) === tail) {
        runQueues.delete(runId);
      }
    });
    runQueues.set(runId, tail);
    return task;
  }

  function trackTask(set, promise) {
    const tracked = Promise.resolve(promise)
      .catch(() => {})
      .finally(() => {
        set.delete(tracked);
      });
    set.add(tracked);
    return tracked;
  }

  function disposeHandleOnce(handle) {
    if (!handle || typeof handle.dispose !== 'function') return Promise.resolve();
    let promise = handleDisposePromises.get(handle);
    if (!promise) {
      let raw;
      try {
        raw = handle.dispose();
      } catch {
        raw = Promise.resolve();
      }
      promise = Promise.resolve(raw)
        .catch(() => {})
        .finally(() => {
          pendingHandleDisposes.delete(promise);
        });
      handleDisposePromises.set(handle, promise);
      pendingHandleDisposes.add(promise);
    }
    return promise;
  }

  function autoReqId(prefix, caseId) {
    return `auto.${prefix}.${caseId}.${crypto.randomBytes(6).toString('hex')}`;
  }

  function maybeCleanupClosedCase(caseId, { targetMemberId = null } = {}) {
    if (!caseId || typeof worktreeManager?.cleanupMemberSessionDir !== 'function') return;
    try {
      const fresh = store.getCase(caseId, { viewer: 'internal_gather' });
      if (!fresh || fresh.state !== 'closed') return;
      cleanupClosedCaseSessionDirs({
        caseRecord: fresh,
        worktreeManager,
        activeHandleRunIds: handles,
        targetMemberId,
      });
    } catch {
      // 闭案目录补清非致命
    }
  }

  function transitionCaseWaiting(caseRecord, reason, { expectedSegment = undefined, exitFact = null, sourceRunId = null } = {}) {
    const requiredSegment = expectedSegment !== undefined
      ? expectedSegment
      : (Number.isSafeInteger(caseRecord?.segment) ? caseRecord.segment : undefined);
    if (!Number.isSafeInteger(requiredSegment) || requiredSegment < 1) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'transitionCaseWaiting 必须提供有效的 expectedSegment。',
      );
    }
    try {
      const res = store.transitionCaseWaiting({
        caseId: caseRecord.id,
        expectedSegment: requiredSegment,
        reason: String(reason || 'waiting').slice(0, 128),
        exitFact,
        sourceRunId,
        actorSubject: 'system',
      });
      return res.transitioned ? res.case : null;
    } catch (err) {
      if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
        return null;
      }
      throw err;
    }
  }

  function transitionCaseClosed(caseRecord, { acceptVersion, summary, expectedSegment = undefined } = {}) {
    const requiredSegment = expectedSegment !== undefined
      ? expectedSegment
      : (Number.isSafeInteger(caseRecord?.segment) ? caseRecord.segment : undefined);
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state === 'closed') return null;
    if (requiredSegment !== undefined && fresh.segment !== requiredSegment) return null;
    try {
      const res = store.controlCase({
        actor: { subject: 'system' },
        input: {
          action: 'close',
          requestId: autoReqId('close', fresh.id),
          caseId: fresh.id,
          expectedRevision: fresh.revision,
          ...(acceptVersion !== undefined ? { acceptVersion } : {}),
          ...(summary !== undefined ? { summary } : {}),
        },
      });
      return res.case;
    } catch (err) {
      if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
        return null;
      }
      throw err;
    }
  }

  const dispatcher = createCaseDispatcher({
    store,
    driverRegistry,
    worktreeManager,
    contextBuilder,
    instanceId: activeInstanceId,
    runsDir,
    dataDir,
    workersState,
    peerServerConfig,
    clock,
    defaultDeadlineMs,
  });

  let advancer;
  let settlement;

  async function stopRunInternal({ runId, reason = 'stopped' } = {}) {
    const runRow = store.getRun(runId, { viewer: 'internal_gather' });
    if (!runRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `运行不存在：${runId}`);
    }

    // 第一步（同步、脱离 runQueues！）：若运行尚未终态或仍有在途交棒准备，置停止冻结标记并撤销令牌
    const hasPendingHandover = pendingHandoverRunIds.has(runId);
    if (!isTerminalRunStatus(runRow.status) || hasPendingHandover) {
      stoppingRunIds.add(runId);
      peerCoordinator.revokeToken(runId);
    }
    const cascadedFromInline = peerCoordinator.cancelParentWaiters(runId, reason, { cascade: false });
    const trackedChildren = childRunsByParent.get(runId);
    const childIds = [...new Set([...cascadedFromInline, ...(trackedChildren ? Array.from(trackedChildren) : [])])];

    const unresolvedRunIds = [];
    const childResults = [];
    for (const childId of childIds) {
      const childRes = await stopRunInternal({ runId: childId, reason: 'parent_stopped' }).catch((err) => ({
        runId: childId,
        status: 'unknown',
        stopping: false,
        unresolvedRunIds: [childId],
        error: err?.message,
      }));
      childResults.push(childRes);
      if (Array.isArray(childRes?.unresolvedRunIds)) {
        for (const u of childRes.unresolvedRunIds) {
          if (!unresolvedRunIds.includes(u)) unresolvedRunIds.push(u);
        }
      }
    }

    const stopDecision = await enqueueRunLifecycle(runId, () => {
      const cur = store.getRun(runId, { viewer: 'internal_gather' });
      if (!cur) return { action: 'missing' };
      if (isTerminalRunStatus(cur.status)) {
        if (pendingHandoverRunIds.has(runId)) {
          stoppingRunIds.add(runId);
          return { action: 'stopping_pending_handover', status: cur.status, reason: cur.reason ?? null };
        }
        stoppingRunIds.delete(runId);
        return { action: 'already_terminal', status: cur.status, reason: cur.reason ?? null, run: cur };
      }

      const driver = driverRegistry.get(cur.adapter);
      const stopCap = driver?.capabilities?.stop ?? null;
      const handle = handles.get(runId);

      if (!stopCap || stopCap === 'external') {
        return {
          action: 'unresolved',
          status: cur.status,
          reason: 'stop_unsupported',
        };
      }
      if (!handle) {
        return {
          action: 'unresolved',
          status: cur.status,
          reason: 'handle_missing',
        };
      }
      if (typeof handle.stop !== 'function') {
        return {
          action: 'unresolved',
          status: cur.status,
          reason: 'stop_unsupported',
        };
      }

      if (cur.status === 'stopping') {
        return { action: 'already_stopping', status: 'stopping' };
      }

      store.applyRunEvent({
        runId,
        instanceId: activeInstanceId,
        event: { type: 'stopping', activityText: `收到停止指令（${reason}），正在安全中断…` },
      });
      return { action: 'stop', handle };
    });

    const awaitBriefSettle = async () => {
      const p = settlePromiseByRunId.get(runId);
      if (!p) return;
      await raceWithTimeout(p.catch(() => {}), stopSettleWaitMs);
    };

    const isConfirmedStopped = (runRec) =>
      Boolean(runRec && isTerminalRunStatus(runRec.status) && !isUnresolvedUnknownRun(runRec));

    if (stopDecision.action === 'already_stopping') {
      await awaitBriefSettle();
      const postRun = store.getRun(runId, { viewer: 'internal_gather' });
      if (!isConfirmedStopped(postRun) && !unresolvedRunIds.includes(runId)) {
        unresolvedRunIds.push(runId);
      }
      return {
        runId,
        status: postRun?.status ?? 'stopping',
        stopping: postRun ? isActiveRunStatus(postRun.status) : true,
        cascadedChildRunIds: childIds,
        unresolvedRunIds,
      };
    }

    if (stopDecision.action === 'stopping_pending_handover') {
      await awaitBriefSettle();
      const stillPending = pendingHandoverRunIds.has(runId);
      const postRun = store.getRun(runId, { viewer: 'internal_gather' });
      if ((stillPending || isUnresolvedUnknownRun(postRun)) && !unresolvedRunIds.includes(runId)) {
        unresolvedRunIds.push(runId);
      }
      return {
        runId,
        status: postRun?.status ?? stopDecision.status,
        stopping: stillPending,
        ...(stillPending ? { reason: 'handover_stop_pending' } : {}),
        cascadedChildRunIds: childIds,
        unresolvedRunIds,
      };
    }

    if (stopDecision.action === 'already_terminal') {
      if (isUnresolvedUnknownRun(stopDecision.run) && !unresolvedRunIds.includes(runId)) {
        unresolvedRunIds.push(runId);
      }
      return {
        runId,
        status: stopDecision.status,
        stopping: false,
        cascadedChildRunIds: childIds,
        unresolvedRunIds,
      };
    }

    if (stopDecision.action === 'unresolved') {
      if (!unresolvedRunIds.includes(runId)) unresolvedRunIds.push(runId);
      return {
        runId,
        status: stopDecision.status,
        stopping: false,
        reason: stopDecision.reason,
        cascadedChildRunIds: childIds,
        unresolvedRunIds,
      };
    }

    if (stopDecision.action === 'stop') {
      try {
        await Promise.resolve(stopDecision.handle.stop());
      } catch {
        if (!unresolvedRunIds.includes(runId)) unresolvedRunIds.push(runId);
      }
      await awaitBriefSettle();
      // P1-9：严格依据落账终态核算 unresolvedRunIds（仍在途或 unknown 一律归入 unresolvedRunIds）
      const postRun = store.getRun(runId, { viewer: 'internal_gather' });
      if (!isConfirmedStopped(postRun) && !unresolvedRunIds.includes(runId)) {
        unresolvedRunIds.push(runId);
      }
      return {
        runId,
        status: postRun?.status ?? 'stopping',
        stopping: postRun ? isActiveRunStatus(postRun.status) : true,
        cascadedChildRunIds: childIds,
        unresolvedRunIds,
      };
    }

    if (!unresolvedRunIds.includes(runId)) unresolvedRunIds.push(runId);
    return { runId, status: 'unknown', stopping: false, cascadedChildRunIds: childIds, unresolvedRunIds };
  }

  function registerParentChildRelation(parentRunId, childRunId) {
    if (!parentRunId || !childRunId) return;
    let set = childRunsByParent.get(parentRunId);
    if (!set) {
      set = new Set();
      childRunsByParent.set(parentRunId, set);
    }
    set.add(childRunId);
  }

  function unregisterParentChildRelation(runId) {
    if (!runId) return;
    // Run 终结时同步清理其作为父键的记录（不残留死父键或空集合）及其在父集合中的子键引用
    childRunsByParent.delete(runId);
    for (const [parentId, set] of childRunsByParent.entries()) {
      if (set.delete(runId) && set.size === 0) {
        childRunsByParent.delete(parentId);
      }
    }
  }

  function computeAskReplyReturnHoldToRefund(runRecord) {
    if (!runRecord || runRecord.input?.inline === true) return null;
    if (runRecord.input?.phase !== 'ask_reply' || !runRecord.input?.askPostId) return null;
    const caseRow = store.getCase(runRecord.caseId, { viewer: 'internal_gather' });
    const siblingRuns = (caseRow?.runs || []).filter(
      (r) => r.triggerPostId === runRecord.triggerPostId && r.id !== runRecord.id,
    );
    const anySiblingAliveOrDone = siblingRuns.some(
      (r) => isActiveRunStatus(r.status) || r.status === 'completed',
    );
    return anySiblingAliveOrDone ? null : runRecord.input.askPostId;
  }

  function settleRunCancelledBeforeSend(
    run,
    reasonMessage,
    { refund = true, preservedWorktreePath = null, bindingPatch = null } = {},
  ) {
    const isInline = Boolean(run.input?.inline === true);
    const task = enqueueRunLifecycle(run.id, () => {
      const cur = store.getRun(run.id, { viewer: 'internal_gather' });
      if (!cur || isTerminalRunStatus(cur.status)) return null;
      const returnHoldPostId = refund ? computeAskReplyReturnHoldToRefund(cur) : null;
      const settleBaseArgs = {
        runId: run.id,
        instanceId: activeInstanceId,
        status: 'cancelled',
        reason: 'cancelled_before_send',
        activityText: reasonMessage,
        ...(bindingPatch ? { bindingPatch } : {}),
        ...(preservedWorktreePath
          ? { result: { warnings: ['worktree_preserved_after_state_change'], preservedWorktreePath } }
          : {}),
        refundBudget: refund,
        ...(returnHoldPostId !== null ? { returnHoldPostId } : {}),
      };
      if (isInline) {
        const settled = store.settleRun(settleBaseArgs);
        peerCoordinator.revokeToken(run.id);
        stoppingRunIds.delete(run.id);
        peerCoordinator.notifyPeerChildSettled(run.id, settled.run, null);
        return { settledRun: settled.run, launchItems: [], caseSignal: null };
      }
      // 单事务原子完成发送前取消结算与后继推进/收口，并统一发射段级 .done 信号
      const triggerPost = store.posts.getPostById(cur.triggerPostId, { viewer: 'internal_gather' });
      let launchMeta = null;
      const commitRes = store.commitRunSettlementAndAdvance({
        ...settleBaseArgs,
        expectedSegment: cur.segment,
        planAdvance: (txState) => {
          const planned = advancer.planAdvanceAfterRunSettled({
            caseRecord: txState.caseRecord,
            settledRun: txState.settledRun,
            settledPost: null,
            triggerPost,
            actionEval: null,
          });
          launchMeta = planned?.launchMeta ?? null;
          return planned?.directive ?? null;
        },
      });
      peerCoordinator.revokeToken(run.id);
      stoppingRunIds.delete(run.id);
      const launchItems =
        !commitRes.savepointRolledBack && launchMeta && commitRes.reservedRuns?.length > 0
          ? advancer.materializeLaunchItems({
              caseRecord: commitRes.case,
              advanceResult: commitRes,
              launchMeta,
            })
          : [];
      let caseSignal = null;
      const latestCase = commitRes.case;
      if (latestCase) {
        const endedAt = commitRes.run.endedAt ?? clock();
        if (latestCase.state === 'waiting') {
          caseSignal = { signalId: `${latestCase.id}.s${latestCase.segment}`, status: 'awaiting_human', endedAt };
        } else if (latestCase.state === 'closed') {
          caseSignal = { signalId: `${latestCase.id}.s${latestCase.segment}`, status: 'completed', endedAt };
        }
      }
      return { settledRun: commitRes.run, launchItems, caseSignal };
    }).then((res) => {
      if (!res?.settledRun) return;
      if (res.launchItems?.length > 0) {
        scheduleLaunchBatch(res.launchItems);
      }
      settlement.emitSignalSafe(res.settledRun.id, res.settledRun.status, res.settledRun.endedAt ?? clock());
      if (res.caseSignal) {
        settlement.emitSignalSafe(res.caseSignal.signalId, res.caseSignal.status, res.caseSignal.endedAt);
      }
      maybeCleanupClosedCase(run.caseId);
    });
    trackTask(settlementTasks, task);
    return task;
  }

  async function launchOneRun({
    caseRecord,
    run,
    member,
    triggerPost,
    workspaceInfo = null,
    deliveryPost = null,
    replies = null,
    requireExistingWorkspace = false,
    dispatcher: itemDispatcher = null,
    precheckedCaps = null,
  }) {
    const activeDispatcher = itemDispatcher ?? dispatcher;
    let handleCreated = false;
    let ensuredSessionDir = null;
    try {
    if (run.input?.parentRunId) {
      registerParentChildRelation(run.input.parentRunId, run.id);
    }

    const assertCaseAndRunCurrent = () => {
      if (draining || disposingCount > 0) {
        throw new ContractError(ERROR_CODES.BUSY, 'Sidecar 正在排空或释放，停止投递。');
      }
      if (stoppingRunIds.has(run.id)) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '运行正在停止，已在发送前拦截。');
      }
      const curRun = store.getRun(run.id, { viewer: 'internal_gather' });
      const curCase = store.getCase(run.caseId, { viewer: 'internal_gather' });
      if (
        !curRun ||
        curRun.instanceId !== activeInstanceId ||
        (curRun.status !== 'starting' && curRun.status !== 'running') ||
        !curCase ||
        curCase.state !== 'running' ||
        curCase.segment !== curRun.segment
      ) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          '委托已暂停、切段或关闭，已在发送前拦截该运行。',
        );
      }
    };

    try {
      assertCaseAndRunCurrent();
    } catch (guardErr) {
      await settleRunCancelledBeforeSend(run, guardErr.message, { refund: true });
      return;
    }

    let capRes = precheckedCaps ?? null;
    if (!capRes) {
      try {
        const hasImages = Array.isArray(caseRecord.config?.imagePaths) && caseRecord.config.imagePaths.length > 0;
        capRes = await activeDispatcher.checkDriverForMember({
          member,
          request: {
            supportsWorktree:
              run.access === 'write' &&
              (caseRecord.config?.workspace?.mode === 'worktree' || caseRecord.config?.workspace?.mode === 'reuse'),
            ...(hasImages ? { supportsImages: true } : {}),
          },
        });
      } catch (err) {
        // P1-11：确认未调用 driver.start() 的预检失败统一退回预算
        const returnHoldPostId = computeAskReplyReturnHoldToRefund(run);
        await settlement.settleRunAndAdvance({
          runId: run.id,
          rawOutcome: {
            status: 'blocked',
            reason: err?.details?.reason || 'driver_unavailable',
            message: err?.message || '驱动不可用。',
          },
          refundBudget: true,
          returnHoldPostId,
          enqueueRunLifecycle,
        });
        return;
      }
    }

    let effectiveWorkspaceInfo = workspaceInfo;
    if (!effectiveWorkspaceInfo) {
      const freshCase = store.getCase(run.caseId, { viewer: 'internal_gather' });
      const wsMode = freshCase?.config?.workspace?.mode || 'direct';
      const isReattachAttempt =
        requireExistingWorkspace ||
        (run.access === 'write' && (wsMode === 'reuse' || (freshCase?.workspaces || []).some((w) => w.kind === 'worktree')));
      const isNewWorktreeAttempt =
        run.access === 'write' && wsMode === 'worktree' && !isReattachAttempt;
      try {
        effectiveWorkspaceInfo = await activeDispatcher.prepareWorkspaceBeforeReserve({
          caseRecord: freshCase || caseRecord,
          member: { ...member, access: run.access },
          runId: run.id,
          expectedSegment: run.segment,
          requireExisting: isReattachAttempt,
        });
      } catch (err) {
        if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
          await settleRunCancelledBeforeSend(run, err.message, {
            refund: true,
            preservedWorktreePath: err?.details?.preservedWorktreePath ?? null,
          });
          return;
        }
        // P1-5 & P1-11：事务外建树失败落 failed、原树重挂失败落 blocked，确认未启动一律退回预算（以发起时的尝试类型为准，不被后续新段创建的 worktree 混淆）
        const returnHoldPostId = computeAskReplyReturnHoldToRefund(run);
        await settlement.settleRunAndAdvance({
          runId: run.id,
          rawOutcome: {
            status: isNewWorktreeAttempt ? 'failed' : 'blocked',
            reason: err?.details?.reason || (isNewWorktreeAttempt ? 'worktree_prepare_failed' : 'workspace_unavailable'),
            message: err?.message || '工作区准备或重挂失败。',
            ...(err?.details?.preservedWorktreePath
              ? { result: { preservedWorktreePath: err.details.preservedWorktreePath } }
              : {}),
          },
          refundBudget: true,
          returnHoldPostId,
          enqueueRunLifecycle,
        });
        return;
      }
    }

    // 异步准备后、调用驱动 start 与发送前再次严格重查当前 Case 状态与 segment
    try {
      assertCaseAndRunCurrent();
    } catch (guardErr) {
      await settleRunCancelledBeforeSend(run, guardErr.message, { refund: true });
      return;
    }

    const latestCase = store.getCase(run.caseId, { viewer: 'internal_gather' });
    const blindReviewActive = typeof latestCase.blockingBlind?.blocked === 'boolean'
      ? latestCase.blockingBlind.blocked
      : latestCase.blindReviewPending;

    // P1-2：调用 driver.start() 前核对并登记本轮真实排他资源键，全包进容错边界防热删预设抛穿事件循环
    let preKeys;
    let spec;
    let mcpServers;
    let sessionPlan = null;
    try {
      preKeys = activeDispatcher.resolvePreStartExclusiveKeys({
        caseRecord: latestCase,
        member: { ...member, access: run.access, purpose: run.purpose },
        run,
        triggerPost,
        adapter: run.adapter,
        workspaceInfo: effectiveWorkspaceInfo,
      });

      const preparedSpec = activeDispatcher.prepareRunSpec({
        caseRecord: latestCase,
        run,
        member: { ...member, access: run.access, purpose: run.purpose },
        triggerPost,
        deliveryPost,
        replies,
        workspaceInfo: effectiveWorkspaceInfo,
        driverEffectiveCaps: capRes.effective,
        blindReviewActive,
        // 仅在确实注入 ovsr-peer MCP 时才按需签发临时 peerToken
        issuePeerToken: () => peerCoordinator.issueToken(run.id),
        effectiveInstanceId: activeInstanceId,
        effectiveMemoryScope: preKeys.effectiveMemoryScope,
      });
      spec = preparedSpec.spec;
      mcpServers = preparedSpec.mcpServers;
      sessionPlan = preparedSpec.sessionPlan ?? null;
    } catch (err) {
      peerCoordinator.revokeToken(run.id);
      const returnHoldPostId = computeAskReplyReturnHoldToRefund(run);
      await settlement.settleRunAndAdvance({
        runId: run.id,
        rawOutcome: {
          status: 'blocked',
          reason: err?.details?.reason || 'worker_preset_missing',
          message: err?.message || '装配运行规格失败。',
        },
        refundBudget: true,
        returnHoldPostId,
        enqueueRunLifecycle,
      });
      return;
    }
    const inlinePeerActive = Array.isArray(mcpServers) && mcpServers.length > 0;
    deadlineByRunId.set(run.id, spec.deadlineAt);

    const ctx = {
      record(event) {
        return enqueueRunLifecycle(run.id, () =>
          store.applyRunEvent({ runId: run.id, instanceId: activeInstanceId, event }),
        );
      },
      beforeSend(binding) {
        return enqueueRunLifecycle(run.id, () => {
          assertCaseAndRunCurrent();
          store.applyRunEvent({ runId: run.id, instanceId: activeInstanceId, event: { type: 'sending' } });
          if (binding && typeof binding === 'object') {
            store.applyRunEvent({
              runId: run.id,
              instanceId: activeInstanceId,
              event: { type: 'bound', binding, inlinePeerActive },
            });
          }
          return { runId: run.id, instanceId: activeInstanceId };
        });
      },
      assertCurrent() {
        assertCaseAndRunCurrent();
      },
      progress(activityText) {
        void enqueueRunLifecycle(run.id, () =>
          store.applyRunEvent({
            runId: run.id,
            instanceId: activeInstanceId,
            event: { type: 'activity', activityText },
          }),
        ).catch(() => {});
      },
    };

    const desiredSessionKey =
      sessionPlan && run.adapter === 'agy-acp'
        ? sessionPlan.sessionKey
        : (sessionPlan?.sessionKey || preKeys.sessionKey);
    const needReserveSessionKey = Boolean(
      desiredSessionKey && !isEquivalentSessionKey(desiredSessionKey, run.sessionKey),
    );
    const needReserveMemoryKey = Boolean(preKeys.memoryKey && preKeys.memoryKey !== run.memoryKey);
    const needRecordInlinePeer = run.execution?.inlinePeerActive !== inlinePeerActive;
    const pendingCodexBinding = run.adapter === 'codex-gpt' ? buildCodexPendingBinding(sessionPlan) : null;
    const needReserveBinding = Boolean(
      pendingCodexBinding &&
        (run.binding?.sessionMode !== pendingCodexBinding.sessionMode ||
          (pendingCodexBinding.pendingThreadId &&
            run.binding?.pendingThreadId !== pendingCodexBinding.pendingThreadId) ||
          (pendingCodexBinding.sessionResetReason &&
            run.binding?.sessionResetReason !== pendingCodexBinding.sessionResetReason) ||
          (Boolean(run.binding?.sessionResetReason) && !pendingCodexBinding.sessionResetReason) ||
          (pendingCodexBinding.resumedFromRunId &&
            run.binding?.resumedFromRunId !== pendingCodexBinding.resumedFromRunId)),
    );
    if (needReserveSessionKey || needReserveMemoryKey || needRecordInlinePeer || needReserveBinding) {
      try {
        await enqueueRunLifecycle(run.id, () => {
          assertCaseAndRunCurrent();
          store.applyRunEvent({
            runId: run.id,
            instanceId: activeInstanceId,
            event: {
              type: 'reserve_keys',
              inlinePeerActive,
              ...(needReserveSessionKey ? { sessionKey: desiredSessionKey } : {}),
              ...(needReserveMemoryKey ? { memoryKey: preKeys.memoryKey } : {}),
              ...(needReserveBinding ? { binding: pendingCodexBinding } : {}),
            },
          });
        });
      } catch (err) {
        peerCoordinator.revokeToken(run.id);
        if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
          await settleRunCancelledBeforeSend(run, err.message, { refund: true });
          return;
        }
        const returnHoldPostId = computeAskReplyReturnHoldToRefund(run);
        await settlement.settleRunAndAdvance({
          runId: run.id,
          rawOutcome: {
            status: 'blocked',
            reason: err?.details?.reason || (err?.code === ERROR_CODES.BUSY ? 'resource_busy' : 'reserve_keys_failed'),
            message: err?.message || '启动前登记排他资源键冲突。',
          },
          refundBudget: true,
          returnHoldPostId,
          enqueueRunLifecycle,
        });
        return;
      }
    }

    // 事务外且已锁住排他键后再准备/重置成员持久会话目录（仅对有 sessionDir 的驱动执行磁盘操作）
    if (sessionPlan && (sessionPlan.mode === 'seed' || sessionPlan.mode === 'resume')) {
      try {
        assertCaseAndRunCurrent();
        if (sessionPlan.sessionDir) {
          if (sessionPlan.resetStaleDir) {
            const freshForReset = store.getCase(run.caseId, { viewer: 'internal_gather' });
            if (
              !canSafelyCleanupMemberSessionDir({
                caseRecord: freshForReset,
                memberId: member.id,
                activeHandleRunIds: handles,
                excludeRunId: run.id,
              })
            ) {
              throw new ContractError(
                ERROR_CODES.BUSY,
                `成员 ${member.id} 的持久会话目录仍被未停稳或未释放运行占用，拒绝重置目录。`,
                { reason: 'session_dir_unreleased' },
              );
            }
            worktreeManager.cleanupMemberSessionDir(
              freshForReset.id,
              sessionPlan.slot,
              sessionPlan.staleSessionDir,
            );
          }
          const ensuredDir = worktreeManager.ensureMemberSessionDir(latestCase.id, sessionPlan.slot, {
            requireExisting: sessionPlan.requireExistingSessionDir,
          });
          ensuredSessionDir = ensuredDir;
          spec.sessionDir = ensuredDir;
          spec.keepSessionDir = true;
          spec.requireExistingSessionDir = sessionPlan.requireExistingSessionDir;
          if (sessionPlan.resumeSessionId) {
            spec.resumeSessionId = sessionPlan.resumeSessionId;
          }
        }
        if (sessionPlan.sessionKey) {
          spec.sessionKey = sessionPlan.sessionKey;
        }
        if (sessionPlan.sessionMeta) {
          spec.sessionMeta = sessionPlan.sessionMeta;
        }
      } catch (err) {
        peerCoordinator.revokeToken(run.id);
        if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
          await settleRunCancelledBeforeSend(run, err.message, { refund: true });
          return;
        }
        const returnHoldPostId = computeAskReplyReturnHoldToRefund(run);
        const failReason =
          err?.code === 'resume_failed'
            ? 'resume_failed'
            : (err?.details?.reason || (err?.code === ERROR_CODES.BUSY ? 'session_dir_unreleased' : 'session_dir_prepare_failed'));
        await settlement.settleRunAndAdvance({
          runId: run.id,
          rawOutcome: {
            status: 'blocked',
            reason: failReason,
            message: err?.message || '准备成员持久会话目录失败。',
            preStartBlocked: true,
            binding: {
              ...(sessionPlan.sessionMeta || {}),
              sessionMode: 'persistent',
              ...(sessionPlan.sessionDir ? { sessionDir: sessionPlan.sessionDir } : {}),
            },
          },
          refundBudget: true,
          returnHoldPostId,
          enqueueRunLifecycle,
        });
        return;
      }
    }

    const earlyExitSessionBinding = ensuredSessionDir
      ? {
          ...(sessionPlan?.sessionMeta || {}),
          sessionMode: 'persistent',
          sessionDir: ensuredSessionDir,
        }
      : null;

    const driver = driverRegistry.get(run.adapter);
    if (!driver || typeof driver.start !== 'function') {
      peerCoordinator.revokeToken(run.id);
      const returnHoldPostId = computeAskReplyReturnHoldToRefund(run);
      await settlement.settleRunAndAdvance({
        runId: run.id,
        rawOutcome: {
          status: 'blocked',
          reason: 'driver_not_registered',
          message: `未注册驱动：${run.adapter}`,
          ...(earlyExitSessionBinding ? { binding: earlyExitSessionBinding } : {}),
        },
        refundBudget: true,
        returnHoldPostId,
        enqueueRunLifecycle,
      });
      return;
    }

    let handle;
    try {
      handle = driver.start(spec, ctx);
      if (!handle || typeof handle !== 'object' || typeof handle.done?.then !== 'function') {
        throw new Error('driver.start() 未返回合法句柄（缺少 done Promise）');
      }
    } catch (err) {
      peerCoordinator.revokeToken(run.id);
      if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
        await settleRunCancelledBeforeSend(run, err.message, {
          refund: true,
          bindingPatch: earlyExitSessionBinding,
        });
        return;
      }
      // 无法确认 driver.start() 是否已派发，诚实落 unknown 且不退款
      await settlement.settleRunAndAdvance({
        runId: run.id,
        rawOutcome: {
          status: 'unknown',
          reason: 'adapter_start_error',
          message: `适配器启动失败：${err?.message || 'unknown'}`,
          ...(earlyExitSessionBinding ? { binding: earlyExitSessionBinding } : {}),
        },
        enqueueRunLifecycle,
      });
      return;
    }

    handles.set(run.id, handle);
    handleCreated = true;

    const settleTask = Promise.resolve(handle.done)
      .then(
        (outcome) =>
          settlement.settleRunAndAdvance({
            runId: run.id,
            rawOutcome: outcome,
            enqueueRunLifecycle,
          }),
        (err) =>
          settlement.settleRunAndAdvance({
            runId: run.id,
            rawOutcome: {
              status: 'unknown',
              reason: err?.code || 'adapter_error',
              message: `适配器异常终止：${err?.message || 'unknown'}`,
            },
            enqueueRunLifecycle,
          }),
      )
      .catch((err) => {
        const sanitizeLogToken = (raw, fallback) =>
          redactSensitiveText(raw).replace(/[\x00-\x1f\x7f\s]+/g, '_').slice(0, 64) || fallback;
        const sanitizeLogMessage = (raw) =>
          redactSensitiveText(raw).replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').slice(0, 200);
        const errCode = sanitizeLogToken(err?.code || 'settlement_error', 'settlement_error');
        const errReason = sanitizeLogToken(err?.details?.reason || errCode, errCode);
        const errMsg = sanitizeLogMessage(err?.message || err);
        process.stderr.write(
          `[case-engine] error stage=settle runId=${String(run.id)} code=${errCode} reason=${errReason} err=${errMsg}\n`,
        );
        let finalStatus = 'unknown';
        let endedAt = clock();
        let runSignalEmitted = false;
        try {
          const existingRun = store.getRun(run.id, { viewer: 'internal_gather' });
          if (!existingRun) return;
          // 旧实例回调不得篡改已归属新实例的 Run 状态或伪造终止信号
          if (existingRun.instanceId !== activeInstanceId) return;

          finalStatus = existingRun.status;
          endedAt = existingRun.endedAt ?? endedAt;
          if (!isTerminalRunStatus(existingRun.status)) {
            const fallback = store.settleRun({
              runId: run.id,
              instanceId: activeInstanceId,
              status: 'unknown',
              reason: 'settlement_error',
              activityText: `结算异常：${errMsg}`,
              releaseWrite: false,
              releaseSession: false,
              refundBudget: false,
            });
            finalStatus = fallback?.run?.status || 'unknown';
            endedAt = fallback?.run?.endedAt ?? endedAt;
          }
          peerCoordinator.revokeToken(run.id);

          const isInlineChildRun = (r) => {
            if (r?.input?.inline === true) return true;
            if (r?.triggerPostId == null) return false;
            const rTrig = store.posts.getPostById(r.triggerPostId, { viewer: 'internal_gather' });
            return Boolean(rTrig?.kind === 'ask' && rTrig.payload?.inline === true);
          };
          const isInlineChild = isInlineChildRun(existingRun);
          let latestCase = null;
          if (!isInlineChild) {
            latestCase = store.getCase(run.caseId, { viewer: 'internal_gather' });
            if (latestCase && latestCase.state === 'running' && latestCase.segment === existingRun.segment) {
              // 轮内 ask_peer 子 Run 按契约仅归档不推进 Case，不得阻挡当前段收口
              const hasOtherActive = (latestCase.runs || []).some(
                (r) => r.id !== run.id && isActiveRunStatus(r.status) && !isInlineChildRun(r),
              );
              if (!hasOtherActive) {
                const rawStage = existingRun.input?.turnContext?.stage;
                const stage = isProtocolStage(rawStage)
                  ? rawStage
                  : (latestCase.template === 'single'
                      ? 'single'
                      : (latestCase.template === 'consult'
                          ? 'consult'
                          : (latestCase.template === 'salon'
                              ? 'salon_turn'
                              : (existingRun.access === 'write' ? 'implement' : 'review'))));
                const rawCycle = existingRun.input?.turnContext?.cycle;
                const waited = transitionCaseWaiting(latestCase, 'settlement_error', {
                  expectedSegment: existingRun.segment,
                  exitFact: createExitFact({
                    class: 'fault',
                    reason: 'settlement_error',
                    anchor: {
                      stage,
                      ...(Number.isSafeInteger(rawCycle) && rawCycle >= 0 ? { cycle: rawCycle } : {}),
                      sourceRunId: run.id,
                    },
                  }),
                  sourceRunId: run.id,
                });
                latestCase = waited ?? store.getCase(run.caseId, { viewer: 'internal_gather' });
              }
            }
          }

          settlement.emitSignalSafe(run.id, finalStatus, endedAt);
          runSignalEmitted = true;
          if (latestCase) {
            if (latestCase.state === 'waiting') {
              settlement.emitSignalSafe(`${latestCase.id}.s${latestCase.segment}`, 'awaiting_human', endedAt);
            } else if (latestCase.state === 'closed') {
              settlement.emitSignalSafe(`${latestCase.id}.s${latestCase.segment}`, 'completed', endedAt);
            }
          }
        } catch (fallbackErr) {
          const fbMsg = sanitizeLogMessage(fallbackErr?.message || fallbackErr);
          process.stderr.write(
            `[case-engine] error stage=settle_fallback runId=${String(run.id)} err=${fbMsg}\n`,
          );
          if (!runSignalEmitted && !(fallbackErr instanceof ContractError && fallbackErr.code === ERROR_CODES.STALE_CONTROL)) {
            settlement.emitSignalSafe(run.id, finalStatus, endedAt);
          }
        }
      })
      .finally(async () => {
        deadlineByRunId.delete(run.id);
        unregisterParentChildRelation(run.id);
        stoppingRunIds.delete(run.id);
        if (settlePromiseByRunId.get(run.id) === settleTask) {
          settlePromiseByRunId.delete(run.id);
        }
        await disposeHandleOnce(handle);
        if (handles.get(run.id) === handle) {
          handles.delete(run.id);
        }
        maybeCleanupClosedCase(run.caseId);
      });

    settlePromiseByRunId.set(run.id, settleTask);
    trackTask(settlementTasks, settleTask);
    } finally {
      if (!handleCreated) {
        deadlineByRunId.delete(run.id);
        unregisterParentChildRelation(run.id);
        stoppingRunIds.delete(run.id);
        maybeCleanupClosedCase(run.caseId);
      }
    }
  }

  function scheduleLaunchBatch(items) {
    if (!Array.isArray(items) || items.length === 0) return;
    for (const item of items) {
      const task = Promise.resolve()
        .then(() => launchOneRun(item))
        .catch((err) => {
          process.stderr.write(
            `[case-engine] error stage=launch runId=${String(item?.run?.id || 'unknown')} err=${String(err?.message || err)}\n`,
          );
          if (item?.run?.id) {
            return settlement.settleRunAndAdvance({
              runId: item.run.id,
              rawOutcome: {
                status: 'unknown',
                reason: 'launch_error',
                message: `启动运行异常：${String(err?.message || 'unknown').slice(0, 200)}`,
              },
              enqueueRunLifecycle,
            }).catch(() => {});
          }
          return undefined;
        });
      trackTask(launchTasks, task);
    }
  }

  const peerCoordinator = createPeerAskCoordinator({
    store,
    dispatcher,
    getInstanceId: () => activeInstanceId,
    isDraining: () => draining || disposingCount > 0,
    isParentStopping: (runId) => stoppingRunIds.has(runId),
    launchPeerRun: (args) => {
      // 纳入 launchTasks 以保证热重载/停机排空等待，同时保留原始 Promise 供 peer.mjs .catch 兜底结算
      const rawPromise = launchOneRun(args);
      trackTask(launchTasks, rawPromise);
      return rawPromise;
    },
    stopPeerRun: (args) => stopRunInternal(args),
    clock,
    defaultTimeoutMs: peerAskTimeoutMs,
    getParentDeadlineAt: (runId) => deadlineByRunId.get(runId) ?? null,
  });

  advancer = createCaseAdvancer({
    store,
    dispatcher,
    getInstanceId: () => activeInstanceId,
    transitionCaseWaiting,
    transitionCaseClosed,
    scheduleLaunchBatch,
    isRunStopping: (runId) => stoppingRunIds.has(runId),
    isHandoverPending: (runId) => pendingHandoverRunIds.has(runId),
    markPendingHandoverEnd: (runId) => pendingHandoverRunIds.delete(runId),
  });

  settlement = createCaseSettlement({
    store,
    worktreeManager,
    signals,
    peerCoordinator,
    advancer,
    scheduleLaunchBatch,
    getInstanceId: () => activeInstanceId,
    isRunStopping: (runId) => stoppingRunIds.has(runId),
    markPendingHandoverStart: (runId) => { if (runId) pendingHandoverRunIds.add(runId); },
    markPendingHandoverEnd: (runId) => { if (runId) pendingHandoverRunIds.delete(runId); },
    transitionCaseWaiting,
    runsDir,
    clock,
  });

  return {
    getInstanceId: () => activeInstanceId,

    /**
     * 启动新委托（支持 single / consult / review_loop / salon 及 dispatch 归一化）。
     */
    async startCase({
      actor = null,
      input,
      kind = null,
      project = null,
      workspace = null,
      hasExplicitTarget = null,
      precomputedIntent = null,
      workersState: startWorkersState = null,
    } = {}) {
      if (draining || disposingCount > 0) {
        throw new ContractError(ERROR_CODES.BUSY, 'Case 引擎正在排空或释放，暂不接受新委托。');
      }

      // 幂等重放先于驱动探测、新注册表严格校验与工作树准备
      const replay = prepareControlReplayIntent({
        store,
        input,
        kind,
        precomputedIntent,
        fallbackRegistry: kind === 'dispatch' ? dispatcher.snapshotWorkersState() : null,
      });
      if (replay) {
        return store.startCase({
          actor,
          input,
          kind,
          project,
          workspace,
          instanceId: activeInstanceId,
          hasExplicitTarget,
          precomputedIntent: replay.replayIntent,
        });
      }

      // 单次 start 全程锁定冻结 workersState 快照，消除并发热读 TOCTOU 竞态
      const pinnedWorkersState = snapshotWorkersState(startWorkersState ?? dispatcher.snapshotWorkersState());
      const scopedDispatcher = dispatcher.withWorkersState(pinnedWorkersState);
      const computedIntent =
        precomputedIntent ??
        buildCanonicalIntentForIdempotency(input, {
          kind,
          ...(kind === 'dispatch' ? { registry: pinnedWorkersState } : {}),
        });
      const { normalized } = computedIntent;
      if (normalized.action !== 'start') {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'startCase 仅接受 start 或 dispatch 意图。');
      }

      // 单发委托若携带 threadId / ephemeral（含 true 与 false），须校验生效驱动为 codex-gpt（防改绑槽位漏过运行期校验）
      if (normalized.template === 'single' && (normalized.threadId !== undefined || normalized.ephemeral !== undefined)) {
        const singleAdapter = scopedDispatcher.resolveAdapterForMember(normalized.members[0]);
        if (singleAdapter !== 'codex-gpt') {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `单发委托成员 ${normalized.members[0].workerId} 当前绑定驱动 ${singleAdapter}，不支持 threadId / ephemeral。`,
            { reason: 'driver_param_unsupported' },
          );
        }
      }

      // 新 Case（protocolVersion >= 1）在 start 边界经 compileCasePlan 强制角色无冲突
      const casePlan = compileCasePlan(
        {
          template: normalized.template,
          members: normalized.members,
          config: {
            protocolVersion: 1,
            maxReworks: normalized.maxReworks,
            startMode: normalized.startMode,
            independentReview: normalized.independentReview,
            ...(normalized.salonEnd !== undefined ? { salonEnd: normalized.salonEnd } : {}),
            ...(normalized.maxRounds !== undefined ? { maxRounds: normalized.maxRounds } : {}),
          },
        },
        { strict: true },
      );

      // 事前核对初始关键成员驱动可用性（避免建 Case 后立即空挂；透传结果避免后续阶段重复探测）
      const initialMembers =
        casePlan.kind === 'review_loop'
          ? [casePlan.lead]
          : normalized.members;
      const hasImages = Array.isArray(normalized.imagePaths) && normalized.imagePaths.length > 0;
      const precheckedCapsByMemberId = {};
      for (const m of initialMembers) {
        const effectiveAccess =
          casePlan.kind === 'review_loop' && m.id === casePlan.lead?.id ? 'write' : m.access;
        precheckedCapsByMemberId[m.id] = await scopedDispatcher.checkDriverForMember({
          member: m,
          request: {
            supportsWorktree:
              effectiveAccess === 'write' &&
              (normalized.workspace?.mode === 'worktree' || normalized.workspace?.mode === 'reuse'),
            ...(hasImages ? { supportsImages: true } : {}),
          },
        });
      }

      const executionSnapshots = {};
      const preStartKeysByMemberId = {};
      const wsSrc =
        workspace && typeof workspace === 'object'
          ? workspace
          : (project?.workspace && typeof project.workspace === 'object' ? project.workspace : null);
      const rawRootForDraft =
        (typeof wsSrc?.checkoutRoot === 'string' && wsSrc.checkoutRoot.trim()) ||
        (typeof project?.root === 'string' && project.root.trim()) ||
        (typeof normalized.projectPath === 'string' && normalized.projectPath.trim()) ||
        null;
      const draftWsMeta = rawRootForDraft
        ? resolveWorkspaceCheckoutMeta(rawRootForDraft, wsSrc, {
            fallbackCwd:
              (typeof wsSrc?.cwd === 'string' && wsSrc.cwd.trim()) ||
              (typeof project?.root === 'string' && project.root.trim()) ||
              (typeof normalized.projectPath === 'string' && normalized.projectPath.trim()) ||
              null,
          })
        : null;
      const effectiveDraftWorkspace = draftWsMeta?.ok
        ? {
            ...(normalized.workspace ?? { mode: 'direct' }),
            ...(wsSrc ?? {}),
            cwd: draftWsMeta.cwd,
            checkoutRoot: draftWsMeta.checkoutRoot,
            checkoutKey: draftWsMeta.checkoutKey,
            cwdRel: draftWsMeta.cwdRel,
            gitState: draftWsMeta.gitState,
          }
        : (wsSrc ?? normalized.workspace ?? { mode: 'direct' });
      const draftCodexConfig = {
        independentReview: normalized.independentReview,
        ...(normalized.threadId ? { threadId: normalized.threadId } : {}),
        ...(normalized.ephemeral !== undefined ? { ephemeral: normalized.ephemeral } : {}),
        ...(shouldDefaultCodexEphemeral(normalized) ? { codexDefaultEphemeral: true } : {}),
        workspace: effectiveDraftWorkspace,
      };
      for (const m of normalized.members) {
        const adapter = scopedDispatcher.resolveAdapterForMember(m);
        executionSnapshots[m.id] = scopedDispatcher.buildSnapshotForMember(m, adapter);
        if (normalized.template === 'single') {
          const preKeys = scopedDispatcher.resolvePreStartExclusiveKeys({
            caseRecord: {
              id: null,
              template: normalized.template,
              members: normalized.members,
              projectId: project?.projectId ?? normalized.projectId ?? null,
              projectRoot: project?.root ?? normalized.projectPath ?? null,
              config: draftCodexConfig,
            },
            member: m,
            triggerPost: null,
            adapter,
            workspaceInfo: { workspace: effectiveDraftWorkspace },
          });
          if (preKeys.sessionKey || preKeys.memoryKey) {
            preStartKeysByMemberId[m.id] = preKeys;
          }
        }
      }

      // 全部模板统一在建案单事务内原子预留首轮触发帖与初始 Run（消灭多成员 running + 0 active runs 空悬窗口）
      const useMinimalSingleWrite = normalized.template === 'single';
      let initialTriggerPost = null;
      let initialRuns = undefined;

      if (!useMinimalSingleWrite) {
        const draftCaseRecord = {
          id: null,
          template: normalized.template,
          members: normalized.members,
          projectId: project?.projectId ?? normalized.projectId ?? null,
          projectRoot: project?.root ?? normalized.projectPath ?? null,
          config: draftCodexConfig,
        };
        const buildInitialRunSpec = ({
          member,
          phase,
          turnContext,
          accessOverride = null,
          purposeOverride = null,
          triggerPost = null,
          workspaceId = null,
          deferWorkspaceLock = false,
          inputExtra = {},
        }) => {
          const adapter = scopedDispatcher.resolveAdapterForMember(member);
          const effectiveAccess = accessOverride ?? member.access;
          const effectivePurpose = purposeOverride ?? member.purpose;
          const normalizedTc = normalizeTurnContext(turnContext);
          const initialInput = {
            phase,
            turnContext: normalizedTc,
            ...inputExtra,
          };
          const preKeys = scopedDispatcher.resolvePreStartExclusiveKeys({
            caseRecord: draftCaseRecord,
            member: { ...member, access: effectiveAccess, purpose: effectivePurpose },
            run: { input: initialInput, access: effectiveAccess, purpose: effectivePurpose, adapter },
            triggerPost,
            adapter,
            workspaceInfo: { workspace: effectiveDraftWorkspace },
          });
          return {
            memberId: member.id,
            purpose: effectivePurpose,
            access: effectiveAccess,
            adapter,
            workspaceId,
            deferWorkspaceLock,
            sessionKey: preKeys.sessionKey,
            memoryKey: preKeys.memoryKey,
            executionSnapshot: executionSnapshots[member.id],
            input: initialInput,
          };
        };

        if (casePlan.kind === 'consult') {
          const members = casePlan.participants;
          const tc = { stage: 'consult', round: 1 };
          initialTriggerPost = {
            kind: 'solicit',
            fromMember: null,
            toMembers: members.map((m) => m.id),
            payload: {
              independentReview: casePlan.blind,
              phase: 'consult',
              turnContext: tc,
            },
          };
          initialRuns = members.map((m) =>
            buildInitialRunSpec({
              member: m,
              phase: 'consult',
              turnContext: tc,
              accessOverride: 'read',
              triggerPost: initialTriggerPost,
            }),
          );
        } else if (casePlan.kind === 'salon') {
          const participants = casePlan.participants;
          if (!casePlan.blindFirst) {
            const firstMember = participants[0];
            const tc = { stage: 'salon_turn', round: 1 };
            initialTriggerPost = {
              kind: 'solicit',
              fromMember: null,
              toMembers: [firstMember.id],
              payload: {
                independentReview: false,
                phase: 'salon_turn',
                round: 1,
                seatIndex: 0,
                unanimousMembers: [],
                turnContext: tc,
              },
            };
            initialRuns = [
              buildInitialRunSpec({
                member: firstMember,
                phase: 'salon_turn',
                turnContext: tc,
                accessOverride: 'read',
                triggerPost: initialTriggerPost,
                inputExtra: { seatIndex: 0, unanimousMembers: [] },
              }),
            ];
          } else {
            const tc = { stage: 'salon_blind', round: 1 };
            initialTriggerPost = {
              kind: 'solicit',
              fromMember: null,
              toMembers: participants.map((m) => m.id),
              payload: {
                independentReview: true,
                phase: 'salon_blind',
                round: 1,
                turnContext: tc,
              },
            };
            initialRuns = participants.map((m) =>
              buildInitialRunSpec({
                member: m,
                phase: 'salon_blind',
                turnContext: tc,
                accessOverride: 'read',
                triggerPost: initialTriggerPost,
              }),
            );
          }
        } else if (casePlan.kind === 'review_loop') {
          const effectiveAuthor = { ...casePlan.lead, purpose: 'implement', access: 'write' };
          const wsMode = normalized.workspace?.mode || 'direct';
          initialRuns = [
            buildInitialRunSpec({
              member: effectiveAuthor,
              phase: 'implement',
              turnContext: { stage: 'implement', cycle: 0, round: 1 },
              accessOverride: 'write',
              purposeOverride: 'implement',
              triggerPost: null,
              workspaceId: wsMode === 'reuse' ? normalized.workspace.workspaceId : null,
              deferWorkspaceLock: wsMode === 'worktree',
            }),
          ];
        } else {
          initialRuns = [];
        }
      }

      const created = store.startCase({
        actor,
        input,
        kind,
        project,
        workspace,
        instanceId: activeInstanceId,
        executionSnapshots,
        ...(Object.keys(preStartKeysByMemberId).length > 0 ? { preStartKeysByMemberId } : {}),
        ...(initialTriggerPost !== null ? { initialTriggerPost } : {}),
        ...(initialRuns !== undefined ? { initialRuns } : {}),
        hasExplicitTarget,
        precomputedIntent: computedIntent,
      });

      if (created.replayed) {
        return created;
      }

      let advRes;
      try {
        advRes = await advancer.advanceOnCaseStart({
          caseRecord: created.case,
          precheckedCapsByMemberId,
          dispatcher: scopedDispatcher,
        });
      } catch (err) {
        // P1-6 & P1-8：start 后续 Run 预留失败时，仅在原段仍为 running 时收口 waiting
        if (!(err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL)) {
          transitionCaseWaiting(created.case, err?.details?.reason || err?.code || 'start_advance_failed', {
            expectedSegment: created.case.segment,
          });
        }
        throw err;
      }

      const refreshed = store.getCase(created.case.id, { viewer: 'external' });

      return {
        receipt: created.receipt,
        case: refreshed,
        runs: advRes?.runs ?? created.runs ?? [],
        replayed: false,
      };
    },

    /**
     * 执行 pause / resume / close / release 控制动作。
     */
    async controlCase({ actor = null, input, precomputedIntent = null } = {}) {
      if (draining || disposingCount > 0) {
        throw new ContractError(ERROR_CODES.BUSY, 'Case 引擎正在排空或释放，暂不接受控制动作。');
      }
      const res = store.controlCase({ actor, input, precomputedIntent });
      if (res.replayed) {
        return res;
      }
      if (input?.action === 'resume') {
        try {
          await advancer.advanceOnResume({
            caseRecord: res.case,
            resumeInput: input,
            controlPost: res.controlPost ?? null,
            resumePlan: res.resumePlan ?? res.controlPost?.payload?.resumePlan ?? null,
          });
        } catch (err) {
          // P1-6 & P1-8：resume 后续 Run 预留失败时，仅在原段仍为 running 时收口 waiting 并补发新段 .done
          if (!(err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL)) {
            transitionCaseWaiting(res.case, err?.details?.reason || err?.code || 'resume_advance_failed', {
              expectedSegment: res.case.segment,
            });
            const failedCase = store.getCase(res.case.id, { viewer: 'internal_gather' });
            if (failedCase && failedCase.segment === res.case.segment && failedCase.state === 'waiting') {
              settlement.emitSignalSafe(`${failedCase.id}.s${failedCase.segment}`, 'awaiting_human', clock());
            }
          }
          throw err;
        }
        const afterCase = store.getCase(res.case.id, { viewer: 'external' });
        if (afterCase && afterCase.segment === res.case.segment) {
          if (afterCase.state === 'waiting') {
            settlement.emitSignalSafe(`${afterCase.id}.s${afterCase.segment}`, 'awaiting_human', clock());
          } else if (afterCase.state === 'closed') {
            settlement.emitSignalSafe(`${afterCase.id}.s${afterCase.segment}`, 'completed', clock());
            maybeCleanupClosedCase(afterCase.id);
          }
        }
        return {
          ...res,
          case: afterCase,
        };
      }
      if (input?.action === 'close') {
        settlement.emitSignalSafe(`${res.case.id}.s${res.case.segment}`, 'completed', clock());
        maybeCleanupClosedCase(res.case.id);
      } else if (input?.action === 'release') {
        if (res.case?.state === 'closed') {
          maybeCleanupClosedCase(res.case.id);
        }
      } else if (input?.action === 'pause') {
        settlement.emitSignalSafe(`${res.case.id}.s${res.case.segment}`, 'awaiting_human', clock());
      }
      return res;
    },

    /**
     * 停止单个 Run（先脱离 runQueues 取消轮内等待并级联停止子 Run，再中断自身句柄）。
     */
    stopRun: stopRunInternal,

    /**
     * 停止整份委托：先冻结推进（转 waiting），再按 capabilities.stop 逐一中断所有在途子 Run，诚实返回 unresolvedRunIds。
     */
    async stopCase({ actor = null, caseId, expectedRevision = null, reason = 'stopped' } = {}) {
      const target = store.getCase(caseId, { viewer: 'internal_gather' });
      if (!target) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${caseId}`);
      }
      if (expectedRevision !== null && target.revision !== expectedRevision) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `委托版本不匹配（期望 revision=${expectedRevision}，当前 revision=${target.revision}）。`,
        );
      }

      // 1) 先冻结状态阻止新 Run 启动（内部 pause 帖使用独立 autoReqId，不占用外部 stop requestId，以便 service 完整落账停止回执）
      let frozenCase = target;
      if (target.state === 'running') {
        const ctrl = store.controlCase({
          actor: actor ?? { subject: 'system' },
          input: {
            action: 'pause',
            requestId: autoReqId('stop', target.id),
            caseId: target.id,
            expectedRevision: target.revision,
            reason,
          },
        });
        frozenCase = ctrl.case;
      }

      // 2) 找出所有活跃 Run 并逐一中断（stopRunInternal 内部先行同步冻结、取消轮内等待并级联停止子 Run）
      const latest = store.getCase(caseId, { viewer: 'internal_gather' });
      const allRuns = latest?.runs || [];
      const activeRuns = allRuns.filter(
        (r) => isActiveRunStatus(r.status) || pendingHandoverRunIds.has(r.id),
      );

      const stoppedRunIds = [];
      const unresolvedRunIds = [];
      // 既有的未核实 unknown（尚未显式 release）亦须诚实计入 unresolvedRunIds
      for (const r of allRuns) {
        if (isUnresolvedUnknownRun(r) && !unresolvedRunIds.includes(r.id)) {
          unresolvedRunIds.push(r.id);
        }
      }
      for (const r of activeRuns) {
        const res = await stopRunInternal({ runId: r.id, reason });
        if (Array.isArray(res.unresolvedRunIds)) {
          for (const u of res.unresolvedRunIds) {
            if (!unresolvedRunIds.includes(u)) unresolvedRunIds.push(u);
          }
        }
        const confirmedStopped =
          res.status &&
          isTerminalRunStatus(res.status) &&
          res.status !== 'unknown' &&
          !res.unresolvedRunIds?.includes(r.id);
        if (confirmedStopped) {
          stoppedRunIds.push(r.id);
        } else if (!unresolvedRunIds.includes(r.id)) {
          unresolvedRunIds.push(r.id);
        }
      }

      settlement.emitSignalSafe(`${frozenCase.id}.s${frozenCase.segment}`, 'awaiting_human', clock());
      return {
        caseId: frozenCase.id,
        state: frozenCase.state,
        revision: frozenCase.revision,
        segment: frozenCase.segment,
        stoppedRunIds,
        unresolvedRunIds,
      };
    },

    /**
     * 可选轮内单工具 ask_peer HTTP 入口。
     */
    handlePeerAsk(payload) {
      return peerCoordinator.handlePeerAsk(payload);
    },

    /**
     * 崩溃恢复：仅将旧实例在途 Run 置 unknown/handle_lost，不重投已发任务、不释放 writer_run_id / session_key / memory_key。
     */
    recover({ instanceId: nextInstanceId } = {}) {
      const recovered = store.recover({ instanceId: nextInstanceId });
      activeInstanceId = recovered.instanceId;
      return recovered;
    },

    /**
     * 是否仍有在途工作。
     */
    hasInFlightWork() {
      return (
        handles.size > 0 ||
        pendingHandleDisposes.size > 0 ||
        pendingHandoverRunIds.size > 0 ||
        runQueues.size > 0 ||
        settlementTasks.size > 0 ||
        launchTasks.size > 0 ||
        peerCoordinator.hasPendingWaiters()
      );
    },

    /**
     * 只读运行期内存表计数快照（供诊断与无泄漏校验）。
     */
    getRuntimeCounts() {
      return {
        handles: handles.size,
        pendingHandleDisposes: pendingHandleDisposes.size,
        pendingHandoverRunIds: pendingHandoverRunIds.size,
        runQueues: runQueues.size,
        settlementTasks: settlementTasks.size,
        launchTasks: launchTasks.size,
        deadlineByRunId: deadlineByRunId.size,
        childRunsByParent: childRunsByParent.size,
        stoppingRunIds: stoppingRunIds.size,
      };
    },

    /**
     * 等待当前已派发的异步启动与结算队列静稳（供测试与优雅关停使用）。
     */
    async waitForIdle({ timeoutMs = 5_000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const pending = [
          ...Array.from(launchTasks),
          ...Array.from(settlementTasks),
          ...Array.from(runQueues.values()),
          ...peerCoordinator.getPendingTasks(),
          ...Array.from(pendingHandleDisposes),
        ];
        if (pending.length === 0) return true;
        const remain = Math.max(1, deadline - Date.now());
        await raceWithTimeout(Promise.allSettled(pending), remain);
      }
      return false;
    },

    /**
     * 优雅停机释放全部活跃句柄与在途轮内等待。
     */
    async disposeAll({ timeoutMs = 10_000 } = {}) {
      draining = true;
      disposingCount += 1;
      const deadline = Date.now() + Math.max(0, timeoutMs);
      try {
        peerCoordinator.cancelAllWaiters('engine_disposing');
        for (const handle of handles.values()) {
          void disposeHandleOnce(handle);
        }
        for (let wave = 0; wave < 32; wave += 1) {
          const waitList = [
            ...Array.from(pendingHandleDisposes),
            ...Array.from(launchTasks),
            ...Array.from(settlementTasks),
            ...Array.from(runQueues.values()),
            ...peerCoordinator.getPendingTasks(),
          ];
          if (waitList.length === 0) break;
          const remain = Math.max(0, deadline - Date.now());
          if (remain === 0) break;
          await raceWithTimeout(Promise.allSettled(waitList), remain);
        }
        handles.clear();
      } finally {
        disposingCount -= 1;
      }
    },
  };
}
