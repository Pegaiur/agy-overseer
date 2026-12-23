// v4 Cases 结案、广播、等待转换与单事务结算推进子域（零静态 node:sqlite）。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import { createExitFact } from '../shared/protocol.mjs';
import { sanitizeReasonToken } from '../shared/validation.mjs';
import { parseStoredJson } from './common.mjs';
import { deriveControlExitFact } from './cases-recovery.mjs';
import { resolveBroadcastBindingsInReserve } from './cases-runs.mjs';
import { loadBlindVisibilityContext } from './visibility.mjs';

function isRecoverableAdvanceError(err) {
  if (!(err instanceof ContractError)) return false;
  if (err.code === ERROR_CODES.STALE_CONTROL) return false;
  if (err.code === ERROR_CODES.BUSY || err.code === ERROR_CODES.REQUEST_CONFLICT) return true;
  if (err.code === ERROR_CODES.INVALID_INPUT) {
    const reason = err.details?.reason;
    return reason === 'budget_exhausted' || reason === 'return_hold_insufficient';
  }
  return false;
}

/**
 * 装配结案/广播/等待与单事务结算推进子域（零静态 SQLite 导入，全部语句初始化期预编译）。
 */
export function createCasesSettlementDomain(ctx, postsDomain, workspacesDomain, queriesDomain, runsDomain, recoveryDomain) {
  const { db } = ctx;

  const stmtCaseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const stmtRunById = db.prepare('SELECT * FROM runs WHERE id = ?');
  const stmtUpdateCaseControl = db.prepare(
    `UPDATE cases
     SET state = ?,
         reason = ?,
         revision = ?,
         segment = ?,
         remaining_runs = ?,
         current_v = ?,
         updated_at = ?,
         closed_at = ?
     WHERE id = ?`,
  );

  function validateCloseRefInTx(caseId, kindLabel, refValue, blindCtx) {
    if (refValue === undefined || refValue === null) return null;
    if (Number.isSafeInteger(refValue) && refValue >= 1) {
      const post = postsDomain.internal.getPostRawById(refValue);
      if (!post || post.caseId !== caseId) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `${kindLabel} 引用的帖 #${refValue} 不存在或不属于本委托。`);
      }
      if (kindLabel === 'acceptVersion') {
        if (post.kind !== 'delivery') {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `acceptVersion 引用的帖 #${refValue} 类型为 ${post.kind}，仅接受有效 delivery 帖。`,
          );
        }
        if (post.payload?.isValidDelivery === false) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `acceptVersion 引用的交付帖 #${refValue} 标记为无效交付，拒绝更新 current_v。`,
          );
        }
        if (post.sourceRunId) {
          const srcRun = stmtRunById.get(post.sourceRunId);
          if (srcRun && srcRun.status !== 'completed') {
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              `acceptVersion 引用的交付帖 #${refValue} 关联运行 ${post.sourceRunId} 终态为 ${srcRun.status}，非 completed，拒绝更新 current_v。`,
            );
          }
          if (blindCtx.hiddenRunIds.has(post.sourceRunId)) {
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              'acceptVersion 指向尚未齐卷公开的盲审产物，拒绝作为结案版本。',
            );
          }
        }
      }
      if (kindLabel === 'reviewId' && blindCtx.unpublishedBlindSolicitIds.has(post.refPostId)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 指向尚未齐卷公开的盲审答卷，拒绝作为结案依据。');
      }
      if (kindLabel === 'reviewId' && blindCtx.hiddenReplyPostIds.has(post.id)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 指向未公开盲审答卷，拒绝作为结案依据。');
      }
      return { kind: 'post', id: post.id };
    }
    if (typeof refValue === 'string' && refValue.trim()) {
      const runRow = stmtRunById.get(refValue.trim());
      if (!runRow || runRow.case_id !== caseId) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `${kindLabel} 引用的运行 ${refValue} 不存在或不属于本委托。`);
      }
      if (kindLabel === 'reviewId') {
        if (runRow.purpose !== 'review') {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `reviewId=${refValue} 对应的运行 purpose=${runRow.purpose} 不是评审运行。`);
        }
        if (blindCtx.hiddenRunIds.has(runRow.id) || blindCtx.unpublishedBlindSolicitIds.has(runRow.trigger_post_id)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 指向尚未齐卷公开的盲审评审运行，拒绝作为结案依据。');
        }
      }
      return { kind: 'run', id: runRow.id };
    }
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `${kindLabel} 格式非法。`);
  }

  function closeCaseInTx({
    caseRow,
    acceptVersion = undefined,
    reviewId = undefined,
    summary = undefined,
    exitFact = null,
    sourceRunId = null,
    broadcastPostId = null,
    actorSubject = 'system',
    requestId = null,
    intent = null,
    canonicalIntent = null,
    ts,
  }) {
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `委托 ${caseRow.id} 已处于 closed 状态。`);
    }
    const blindCtx = loadBlindVisibilityContext(db, caseRow.id);
    const acceptRef = validateCloseRefInTx(caseRow.id, 'acceptVersion', acceptVersion, blindCtx);
    validateCloseRefInTx(caseRow.id, 'reviewId', reviewId, blindCtx);
    const nextCurrentV = acceptRef?.kind === 'post' ? acceptRef.id : caseRow.current_v;
    const nextRevision = caseRow.revision + 1;
    const effectiveReqId = requestId || `auto.close.${caseRow.id}.s${caseRow.segment}.r${nextRevision}.${ctx.idGenerator()}`;
    const stageOverride = exitFact !== undefined && exitFact !== null
      ? null
      : recoveryDomain.internal.resolveControlExitStage(caseRow, 'closed', { sourceRunId });
    const validatedExit = deriveControlExitFact({
      caseRow,
      action: 'close',
      reason: 'closed',
      stageOverride,
      currentV: nextCurrentV,
      currentQ: caseRow.current_q,
      sourceRunId,
      broadcastPostId,
      exitFact,
    });
    const persistedReason = validatedExit.reason;
    workspacesDomain.internal.releaseWorkspaceOwnerIfIdleInTx(caseRow.id, ts);
    stmtUpdateCaseControl.run(
      'closed',
      persistedReason,
      nextRevision,
      caseRow.segment,
      caseRow.remaining_runs,
      nextCurrentV,
      ts,
      ts,
      caseRow.id,
    );
    const receipt = {
      accepted: true,
      action: 'close',
      requestId: effectiveReqId,
      caseId: caseRow.id,
      state: 'closed',
      segment: caseRow.segment,
      revision: nextRevision,
      waitId: `${caseRow.id}.s${caseRow.segment}`,
      ...(acceptVersion !== undefined ? { acceptVersion } : {}),
      ...(reviewId !== undefined ? { reviewId } : {}),
    };
    const controlPost = postsDomain.internal.appendControlPostInTx({
      caseId: caseRow.id,
      segment: caseRow.segment,
      requestId: effectiveReqId,
      payload: {
        action: 'close',
        ...(intent ? { intent } : {}),
        ...(canonicalIntent ? { canonicalIntent } : {}),
        ...(actorSubject ? { actorSubject } : {}),
        ...(summary !== undefined ? { summary } : {}),
        exit: validatedExit,
      },
      receipt,
      createdAt: ts,
    });
    return { receipt, controlPost, exitFact: validatedExit };
  }

  function assertCaseReadyForReserve(caseId, expectedCaseState, expectedSegment) {
    const caseRow = stmtCaseById.get(caseId);
    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${caseId}`);
    }
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `委托 ${caseId} 已关闭，不可预留新运行。`);
    }
    if (expectedCaseState !== null && caseRow.state !== expectedCaseState) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `委托 ${caseId} 状态已变更为 ${caseRow.state}（期望 ${expectedCaseState}），取消预留。`,
        { reason: 'state_changed_before_reserve' },
      );
    }
    if (expectedSegment !== null && caseRow.segment !== expectedSegment) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `委托 ${caseId} 段号已变更为 ${caseRow.segment}（期望 ${expectedSegment}），取消预留。`,
        { reason: 'state_changed_before_reserve' },
      );
    }
    return caseRow;
  }

  return {
    internal: { closeCaseInTx },

    methods: {
      publishBroadcast(params = {}) {
        ctx.assertOpen();
        return ctx.withTx(() => postsDomain.internal.appendBroadcastPostInTx(params));
      },

      publishBroadcastAndReserve({
        caseId,
        expectedSegment = null,
        expectedCaseState = 'running',
        broadcast = null,
        reserve = null,
        instanceId = null,
      } = {}) {
        ctx.assertOpen();
        const effectiveInstanceId = runsDomain.internal.resolveInstanceId(instanceId);
        const ts = ctx.clock();
        return ctx.withTx(() => {
          const caseRow = assertCaseReadyForReserve(caseId, expectedCaseState, expectedSegment);
          let broadcastPost = null;
          let broadcastCreated = false;
          if (isPlainObject(broadcast)) {
            const bcRes = postsDomain.internal.appendBroadcastPostInTx({
              caseId,
              segment: caseRow.segment,
              refPostId: broadcast.refPostId ?? null,
              fromMember: broadcast.fromMember ?? null,
              toMembers: broadcast.toMembers ?? [],
              sourceRunId: broadcast.sourceRunId ?? null,
              payload: broadcast.payload ?? {},
              createdAt: broadcast.createdAt ?? ts,
            });
            broadcastPost = bcRes.post;
            broadcastCreated = bcRes.created;
          }
          if (!isPlainObject(reserve)) {
            return { ok: true, broadcastPost, broadcastCreated, reserved: null };
          }
          const bound = resolveBroadcastBindingsInReserve(reserve, broadcastPost?.id ?? null);
          const reserved = runsDomain.internal.reserveTriggerPostAndRunsInTx({
            caseRow: stmtCaseById.get(caseId),
            segment: caseRow.segment,
            triggerPostId: bound.triggerPost ? null : bound.triggerPostId,
            triggerPost: bound.triggerPost,
            runs: bound.runs,
            instanceId: effectiveInstanceId,
            ts,
            useReturnHoldPostId: reserve.useReturnHoldPostId ?? null,
          });
          return { ok: true, broadcastPost, broadcastCreated, reserved };
        });
      },

      transitionCaseWaiting({
        caseId,
        expectedSegment = null,
        expectedRevision = null,
        reason = 'waiting',
        exitFact = null,
        sourceRunId = null,
        broadcastPostId = null,
        actorSubject = 'system',
      } = {}) {
        ctx.assertOpen();
        if (typeof caseId !== 'string' || !caseId.trim()) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'transitionCaseWaiting 缺少有效 caseId。');
        }
        const ts = ctx.clock();
        return ctx.withTx(() => {
          const caseRow = stmtCaseById.get(caseId.trim());
          if (!caseRow || caseRow.state !== 'running') {
            return { transitioned: false, case: caseRow ? queriesDomain.internal.getCaseImpl(caseRow.id) : null, controlPost: null, receipt: null };
          }
          if (expectedSegment !== null && caseRow.segment !== expectedSegment) {
            return { transitioned: false, case: queriesDomain.internal.getCaseImpl(caseRow.id), controlPost: null, receipt: null };
          }
          if (expectedRevision !== null && caseRow.revision !== expectedRevision) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `委托版本不匹配（期望 revision=${expectedRevision}，当前 revision=${caseRow.revision}）。`,
            );
          }
          const transitioned = recoveryDomain.internal.transitionCaseWaitingInTx({
            caseRow,
            reason,
            exitFact,
            sourceRunId,
            broadcastPostId,
            actorSubject,
            ts,
          });
          return {
            transitioned: true,
            receipt: transitioned.receipt,
            controlPost: transitioned.controlPost,
            exitFact: transitioned.exitFact,
            case: queriesDomain.internal.getCaseImpl(caseRow.id),
          };
        });
      },

      /**
       * 单事务原子结算与推进：planAdvance 执行失败与 SAVEPOINT 预留回滚严格解耦，
       * 仅可恢复业务冲突/预算耗尽转 waiting，内部 INVALID_INPUT 契约违约快速失败。
       */
      commitRunSettlementAndAdvance({
        runId,
        instanceId = null,
        status,
        reason = null,
        result = null,
        bindingPatch = null,
        observedPatch = null,
        stopEvidence = undefined,
        stopVerified = undefined,
        activityText = null,
        releaseWrite = true,
        releaseSession = null,
        refundBudget = false,
        preStartBlocked = false,
        returnHoldPostId = null,
        deliveryPost = null,
        replyPost = null,
        updateCurrentV = undefined,
        expectedSegment = null,
        stoppedDuringSettlement = false,
        broadcast = null,
        planAdvance = null,
        advance = null,
        onReserveFailureExitFact = null,
      } = {}) {
        ctx.assertOpen();
        const ts = ctx.clock();
        return ctx.withTx(() => {
          const settleRes = runsDomain.internal.settleRunInTx({
            runId,
            instanceId,
            status,
            reason,
            result,
            bindingPatch,
            observedPatch,
            stopEvidence,
            stopVerified,
            activityText,
            releaseWrite,
            releaseSession,
            refundBudget,
            preStartBlocked,
            returnHoldPostId,
            deliveryPost,
            replyPost,
            updateCurrentV,
            requireExplicitValidDelivery: true,
            ts,
          });

          const caseId = settleRes.run.caseId;
          const makeEarlyReturn = (guardFailedReason, caseRow, transition = null) => ({
            ...settleRes,
            case: caseRow ? queriesDomain.internal.getCaseImpl(caseId) : null,
            advanced: false,
            guardFailedReason,
            broadcastPost: null,
            broadcastCreated: false,
            triggerPost: null,
            reservedRuns: [],
            remainingRuns: caseRow ? caseRow.remaining_runs : 0,
            returnHolds: caseRow ? parseStoredJson(caseRow.return_holds_json, 'cases.return_holds_json') : {},
            transition,
            savepointRolledBack: false,
          });

          if (settleRes.alreadySettled) {
            return makeEarlyReturn('already_settled', stmtCaseById.get(caseId));
          }

          const freshCaseRow = stmtCaseById.get(caseId);
          const requiredSegment = expectedSegment !== null ? expectedSegment : settleRes.run.segment;
          if (!freshCaseRow || freshCaseRow.state !== 'running' || freshCaseRow.segment !== requiredSegment) {
            const guardReason = !freshCaseRow
              ? 'case_missing'
              : (freshCaseRow.state !== 'running' ? 'case_not_running' : 'segment_mismatch');
            return makeEarlyReturn(guardReason, freshCaseRow);
          }

          if (stoppedDuringSettlement) {
            if (
              isPlainObject(advance) &&
              (
                (advance.refundHoldPostId !== undefined && advance.refundHoldPostId !== null) ||
                (Number.isSafeInteger(advance.refundAmount) && advance.refundAmount > 0)
              )
            ) {
              runsDomain.internal.refundBudgetInTx({
                caseRow: stmtCaseById.get(caseId),
                amount: Number.isSafeInteger(advance.refundAmount) && advance.refundAmount > 0 ? advance.refundAmount : 0,
                holdPostId: advance.refundHoldPostId ?? null,
                refundHold: advance.refundHold !== false,
                ts,
              });
            }
            const transitionResult = recoveryDomain.internal.transitionCaseWaitingInTx({
              caseRow: stmtCaseById.get(caseId),
              reason: 'stopped_during_settlement',
              sourceRunId: settleRes.run.id,
              broadcastPostId: null,
              actorSubject: isPlainObject(advance?.transition) ? (advance.transition.actorSubject ?? 'system') : 'system',
              ts,
            });
            return makeEarlyReturn('stopped_during_settlement', stmtCaseById.get(caseId), transitionResult);
          }

          const effectiveInstanceId = runsDomain.internal.resolveInstanceId(instanceId ?? settleRes.run.instanceId);
          let broadcastPost = null;
          let broadcastCreated = false;
          const broadcastPosts = [];
          let createdTriggerPost = null;
          let reservedRuns = [];
          let transitionResult = null;
          let savepointRolledBack = false;
          let advanceHalted = false;
          let reserveError = null;

          const writeBroadcast = (bcSpec) => {
            if (!isPlainObject(bcSpec)) return null;
            const bcRes = postsDomain.internal.appendBroadcastPostInTx({
              caseId,
              segment: freshCaseRow.segment,
              refPostId: bcSpec.refPostId ?? null,
              fromMember: bcSpec.fromMember ?? null,
              toMembers: bcSpec.toMembers ?? [],
              sourceRunId: bcSpec.sourceRunId ?? null,
              payload: bcSpec.payload ?? {},
              createdAt: bcSpec.createdAt ?? ts,
            });
            broadcastPosts.push(bcRes.post);
            broadcastPost = bcRes.post;
            broadcastCreated = bcRes.created;
            return bcRes.post;
          };

          const writeBroadcastSpecs = (bcListOrSingle) => {
            let lastWritten = null;
            if (Array.isArray(bcListOrSingle)) {
              for (const spec of bcListOrSingle) {
                const post = writeBroadcast(spec);
                if (post) lastWritten = post;
              }
            } else if (isPlainObject(bcListOrSingle)) {
              lastWritten = writeBroadcast(bcListOrSingle);
            }
            return lastWritten;
          };

          if (isPlainObject(broadcast)) {
            writeBroadcast(broadcast);
          }

          const resolveMatchingBroadcastId = (rawFact, candidates = broadcastPosts) => {
            if (!Array.isArray(candidates) || candidates.length === 0) return null;
            const targetSolicitId = rawFact?.anchor?.solicitPostId;
            if (Number.isSafeInteger(targetSolicitId) && targetSolicitId >= 1) {
              for (let i = candidates.length - 1; i >= 0; i -= 1) {
                const bc = candidates[i];
                if (bc && bc.refPostId === targetSolicitId) return bc.id;
              }
              return null;
            }
            return candidates.at(-1)?.id ?? null;
          };

          const makeTxState = () => ({
            caseRow: stmtCaseById.get(caseId),
            caseRecord: queriesDomain.internal.getCaseImpl(caseId, { viewer: 'internal_gather' }),
            settledRun: settleRes.run,
            settledPost: settleRes.post ?? null,
            broadcastPost,
            broadcastCreated,
            stoppedDuringSettlement: Boolean(stoppedDuringSettlement),
            ts,
          });

          const transitionWaitingOnError = (err, directive = null, { rolledBackSavepoint = false } = {}) => {
            advanceHalted = true;
            if (rolledBackSavepoint) savepointRolledBack = true;
            const fallbackReason = sanitizeReasonToken(
              err?.details?.reason || (err.code === ERROR_CODES.BUSY ? 'workspace_busy' : err.code),
              'reserve_failed',
            );
            reserveError = {
              code: err.code,
              reason: fallbackReason,
              message: err.message,
            };
            const refundHoldId =
              directive?.reserve?.useReturnHoldPostId !== undefined &&
              directive?.reserve?.useReturnHoldPostId !== null &&
              directive?.refundHoldOnReserveFailure !== false
                ? directive.reserve.useReturnHoldPostId
                : (directive?.refundHoldPostId ?? null);
            if (refundHoldId !== null) {
              runsDomain.internal.refundBudgetInTx({
                caseRow: stmtCaseById.get(caseId),
                amount: 0,
                holdPostId: refundHoldId,
                refundHold: true,
                ts,
              });
            }
            const failureFactFn = directive?.onReserveFailureExitFact ?? onReserveFailureExitFact;
            let exitFact = typeof failureFactFn === 'function'
              ? failureFactFn(reserveError, makeTxState())
              : null;
            const matchedBcId = resolveMatchingBroadcastId(exitFact);
            if (exitFact && matchedBcId !== null && exitFact.anchor?.broadcastPostId === undefined) {
              exitFact = createExitFact({
                ...exitFact,
                anchor: { ...exitFact.anchor, broadcastPostId: matchedBcId },
              });
            }
            transitionResult = recoveryDomain.internal.transitionCaseWaitingInTx({
              caseRow: stmtCaseById.get(caseId),
              reason: fallbackReason,
              exitFact,
              sourceRunId: settleRes.run.id,
              broadcastPostId: matchedBcId,
              ts,
            });
          };

          let directive = isPlainObject(advance) ? advance : null;
          if (typeof planAdvance === 'function') {
            try {
              const planned = planAdvance(makeTxState());
              directive = isPlainObject(planned) ? planned : null;
            } catch (err) {
              if (isRecoverableAdvanceError(err)) {
                transitionWaitingOnError(err, directive, { rolledBackSavepoint: false });
                directive = null;
              } else {
                throw err;
              }
            }
          }

          if (!advanceHalted) {
            if (Array.isArray(directive?.broadcasts)) {
              writeBroadcastSpecs(directive.broadcasts);
            } else if (directive?.broadcast) {
              writeBroadcast(directive.broadcast);
            }
          }

          if (!advanceHalted && directive) {
            if (directive.peerActionFailure && isPlainObject(directive.peerActionFailure)) {
              const targetRunId =
                typeof directive.peerActionFailure.runId === 'string' && directive.peerActionFailure.runId.trim()
                  ? directive.peerActionFailure.runId.trim()
                  : settleRes.run.id;
              runsDomain.internal.recordRunPeerActionFailureInTx(
                targetRunId,
                directive.peerActionFailure,
                ts,
              );
            }
            if (directive.reserve) {
              try {
                const rsv = ctx.withSavepoint('ovsr_advance_sp', () => {
                  const latestRow = stmtCaseById.get(caseId);
                  if (!latestRow || latestRow.state !== 'running' || latestRow.segment !== requiredSegment) {
                    throw new ContractError(
                      ERROR_CODES.STALE_CONTROL,
                      `委托 ${caseId} 状态或段号在预留前已变更，取消后继推进。`,
                      { reason: 'state_changed_before_reserve' },
                    );
                  }
                  const targetSeg = Number.isSafeInteger(directive.reserve.segment) && directive.reserve.segment >= 1
                    ? directive.reserve.segment
                    : latestRow.segment;
                  const bound = resolveBroadcastBindingsInReserve(directive.reserve, broadcastPost?.id ?? null);
                  return runsDomain.internal.reserveTriggerPostAndRunsInTx({
                    caseRow: latestRow,
                    segment: targetSeg,
                    triggerPostId: bound.triggerPost ? null : bound.triggerPostId,
                    triggerPost: bound.triggerPost,
                    runs: bound.runs,
                    instanceId: effectiveInstanceId,
                    ts,
                    returnHoldForPostId: directive.reserve.returnHoldForPostId ?? null,
                    returnHoldCount: directive.reserve.returnHoldCount ?? 0,
                    useReturnHoldPostId: directive.reserve.useReturnHoldPostId ?? null,
                  });
                });
                createdTriggerPost = rsv.triggerPost ?? null;
                reservedRuns = rsv.runs;
              } catch (err) {
                if (isRecoverableAdvanceError(err)) {
                  if (directive.deferReserveFailureWhileActiveSiblings === true) {
                    savepointRolledBack = true;
                    advanceHalted = true;
                    const fallbackReason = sanitizeReasonToken(
                      err?.details?.reason || (err.code === ERROR_CODES.BUSY ? 'workspace_busy' : err.code),
                      'reserve_failed',
                    );
                    reserveError = {
                      code: err.code,
                      reason: fallbackReason,
                      message: err.message,
                    };
                    const targetRunId =
                      typeof directive.peerActionTargetRunId === 'string' && directive.peerActionTargetRunId.trim()
                        ? directive.peerActionTargetRunId.trim()
                        : settleRes.run.id;
                      runsDomain.internal.recordRunPeerActionFailureInTx(
                        targetRunId,
                        {
                          action: typeof directive.peerActionKind === 'string' ? directive.peerActionKind : 'ask_peer',
                          code: fallbackReason,
                          reason: fallbackReason,
                          exitClass: fallbackReason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
                        },
                        ts,
                      );
                    } else if (typeof directive.onReserveFailurePlan === 'function') {
                      savepointRolledBack = true;
                      advanceHalted = true;
                      const fallbackReason = sanitizeReasonToken(
                        err?.details?.reason || (err.code === ERROR_CODES.BUSY ? 'workspace_busy' : err.code),
                        'reserve_failed',
                      );
                      reserveError = {
                        code: err.code,
                        reason: fallbackReason,
                        message: err.message,
                      };
                      const targetRunId =
                        typeof directive.peerActionTargetRunId === 'string' && directive.peerActionTargetRunId.trim()
                          ? directive.peerActionTargetRunId.trim()
                          : settleRes.run.id;
                      runsDomain.internal.recordRunPeerActionFailureInTx(
                        targetRunId,
                        {
                          action: typeof directive.peerActionKind === 'string' ? directive.peerActionKind : 'ask_peer',
                          code: fallbackReason,
                          reason: fallbackReason,
                          exitClass: fallbackReason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
                        },
                        ts,
                      );
                      // SAVEPOINT 已完整回滚本次失败预留（含初次 ask_peer 帖与新建 hold），此处仅对既有 returnHold 按策略退费
                      if (
                        directive.reserve?.useReturnHoldPostId !== undefined &&
                        directive.reserve?.useReturnHoldPostId !== null &&
                        directive.refundHoldOnReserveFailure !== false
                      ) {
                        runsDomain.internal.refundBudgetInTx({
                          caseRow: stmtCaseById.get(caseId),
                          amount: 0,
                          holdPostId: directive.reserve.useReturnHoldPostId,
                          refundHold: true,
                          ts,
                        });
                      }
                      const fbPlanned = directive.onReserveFailurePlan(reserveError, makeTxState());
                      const fbDir = isPlainObject(fbPlanned?.directive)
                        ? fbPlanned.directive
                        : (isPlainObject(fbPlanned) ? fbPlanned : null);
                      const fbStartIdx = broadcastPosts.length;
                      if (Array.isArray(fbDir?.broadcasts)) {
                        writeBroadcastSpecs(fbDir.broadcasts);
                      } else if (isPlainObject(fbDir?.broadcast)) {
                        writeBroadcast(fbDir.broadcast);
                      }
                      const fbBroadcasts = broadcastPosts.slice(fbStartIdx);
                      if (fbDir?.transition?.state === 'waiting') {
                        const rawFact = fbDir.transition.exitFact;
                        const matchedFbBcId = resolveMatchingBroadcastId(rawFact, fbBroadcasts);
                        const finalFact = rawFact && matchedFbBcId !== null && rawFact.anchor?.broadcastPostId === undefined
                          ? createExitFact({ ...rawFact, anchor: { ...rawFact.anchor, broadcastPostId: matchedFbBcId } })
                          : rawFact;
                        transitionResult = recoveryDomain.internal.transitionCaseWaitingInTx({
                          caseRow: stmtCaseById.get(caseId),
                          reason: fbDir.transition.reason || fallbackReason,
                          exitFact: finalFact,
                          sourceRunId: targetRunId,
                          broadcastPostId: matchedFbBcId,
                          actorSubject: fbDir.transition.actorSubject ?? 'system',
                          ts,
                        });
                      }
                    } else {
                      transitionWaitingOnError(err, directive, { rolledBackSavepoint: true });
                    }
                } else {
                  throw err;
                }
              }
            }

            if (!advanceHalted) {
              if (
                (directive.refundHoldPostId !== undefined && directive.refundHoldPostId !== null) ||
                (Number.isSafeInteger(directive.refundAmount) && directive.refundAmount > 0)
              ) {
                runsDomain.internal.refundBudgetInTx({
                  caseRow: stmtCaseById.get(caseId),
                  amount: Number.isSafeInteger(directive.refundAmount) && directive.refundAmount > 0 ? directive.refundAmount : 0,
                  holdPostId: directive.refundHoldPostId ?? null,
                  refundHold: directive.refundHold !== false,
                  ts,
                });
              }
              const attachBroadcastAnchor = (rawFact) => {
                if (!rawFact) return { fact: null, broadcastId: resolveMatchingBroadcastId(null) };
                if (rawFact.anchor?.broadcastPostId !== undefined) {
                  return { fact: rawFact, broadcastId: rawFact.anchor.broadcastPostId };
                }
                const matchedId = resolveMatchingBroadcastId(rawFact);
                if (matchedId === null) {
                  return { fact: rawFact, broadcastId: null };
                }
                return {
                  fact: createExitFact({
                    ...rawFact,
                    anchor: { ...rawFact.anchor, broadcastPostId: matchedId },
                  }),
                  broadcastId: matchedId,
                };
              };
              if (directive.transition?.state === 'waiting') {
                const attached = attachBroadcastAnchor(directive.transition.exitFact);
                transitionResult = recoveryDomain.internal.transitionCaseWaitingInTx({
                  caseRow: stmtCaseById.get(caseId),
                  reason: directive.transition.reason || 'waiting',
                  exitFact: attached.fact,
                  sourceRunId: settleRes.run.id,
                  broadcastPostId: attached.broadcastId,
                  actorSubject: directive.transition.actorSubject ?? 'system',
                  ts,
                });
              } else if (directive.transition?.state === 'closed') {
                const attached = attachBroadcastAnchor(directive.transition.exitFact);
                transitionResult = closeCaseInTx({
                  caseRow: stmtCaseById.get(caseId),
                  acceptVersion: directive.transition.acceptVersion,
                  reviewId: directive.transition.reviewId,
                  summary: directive.transition.summary,
                  exitFact: attached.fact,
                  sourceRunId: settleRes.run.id,
                  broadcastPostId: attached.broadcastId,
                  actorSubject: directive.transition.actorSubject ?? 'system',
                  ts,
                });
              }
            }
          }

          const finalCaseRow = stmtCaseById.get(caseId);
          return {
            ...settleRes,
            case: queriesDomain.internal.getCaseImpl(caseId),
            advanced: true,
            broadcastPost,
            broadcastPosts,
            broadcastCreated,
            triggerPost: createdTriggerPost,
            reservedRuns,
            remainingRuns: finalCaseRow.remaining_runs,
            returnHolds: parseStoredJson(finalCaseRow.return_holds_json, 'cases.return_holds_json'),
            transition: transitionResult,
            savepointRolledBack,
            ...(reserveError ? { reserveError } : {}),
          };
        });
      },
    },
  };
}
