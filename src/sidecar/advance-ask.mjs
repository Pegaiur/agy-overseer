// Case 回合末 ask_peer 齐卷返航与 return_holds 恢复消费子模块（Sidecar 层）。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import { inheritTurnContext } from '../shared/protocol.mjs';
import { findCaseMember, resolveOriginTurnContext } from './peer.mjs';
import {
  buildGatherRepliesSnapshot,
  evaluateGatherStatus,
  findOriginConsultSolicitPost,
  hasOtherActiveConsultSiblings,
} from './advance-gather-eval.mjs';
import {
  buildAnchor,
  buildReserveFailureExitFact,
  findOwnedWorktree,
  makeWaitDirective,
  resolveActionErrorReason,
} from './advance-helpers.mjs';

/**
 * 创建回合末 ask_peer 返航规划与 return_holds 恢复消费器。
 */
export function createAdvanceAsk(ctx) {
  const {
    store,
    getInstanceId,
    transitionCaseWaiting,
    isHandoverPending,
    tryMakeRunSpec,
    getPostByIdInternal,
    getExistingGatherBroadcast,
    materializeLaunchItems,
  } = ctx;

  function planAskGatherAndReturn({
    caseRecord,
    askPost,
    settledRun = null,
    existingBroadcast = null,
    arbitrateOriginConsult = null,
  }) {
    const parentTc = isPlainObject(askPost?.payload?.turnContext)
      ? askPost.payload.turnContext
      : resolveOriginTurnContext(caseRecord, {
          memberId: askPost.fromMember,
          access: askPost.payload?.returnAccess,
          purpose: askPost.payload?.returnPurpose,
          input: {
            phase: askPost.payload?.returnPhase ?? null,
            deliveryPostId: askPost.payload?.returnDeliveryPostId ?? null,
            gatherPostId: askPost.payload?.returnGatherPostId ?? null,
            round: askPost.payload?.round ?? null,
          },
        });
    const returnTc = parentTc
      ? inheritTurnContext(parentTc, {
          via: 'ask_return',
          originRunId: askPost.sourceRunId ?? settledRun?.id ?? undefined,
        })
      : undefined;
    const baseAnchor = buildAnchor({
      stage: returnTc?.stage ?? 'consult',
      cycle: returnTc?.cycle,
      sourceRunId: settledRun?.id ?? askPost.sourceRunId ?? undefined,
      deliveryPostId: returnTc?.deliveryPostId,
      solicitPostId: askPost.id,
      broadcastPostId: returnTc?.broadcastPostId,
    });

    const originConsultSolicit =
      caseRecord.template === 'consult' && returnTc?.stage !== 'rework'
        ? findOriginConsultSolicitPost(caseRecord, askPost, returnTc, getPostByIdInternal)
        : null;
    const isNonBlindConsultAsk = Boolean(
      originConsultSolicit &&
      originConsultSolicit.payload?.independentReview !== true &&
      askPost.sourceRunId,
    );
    const deferForActiveConsultSiblings = Boolean(
      isNonBlindConsultAsk &&
      hasOtherActiveConsultSiblings({
        caseRecord,
        solicitPost: originConsultSolicit,
        excludeRunId: settledRun?.id ?? null,
        store,
        isHandoverPending,
      }),
    );
    const waitOrDeferAskFailure = (exitClass, reason, extra = {}) => {
      if (deferForActiveConsultSiblings) {
        return {
          directive: {
            ...extra,
            peerActionFailure: {
              runId: askPost.sourceRunId,
              action: 'ask_peer',
              code: reason,
              reason,
              exitClass,
            },
          },
          launchMeta: null,
          summary: { action: 'awaiting_other_runs', reason },
        };
      }
      if (isNonBlindConsultAsk && typeof arbitrateOriginConsult === 'function') {
        const peerActionFailure = {
          runId: askPost.sourceRunId,
          action: 'ask_peer',
          code: reason,
          reason,
          exitClass,
        };
        const patchedReturnHolds = isPlainObject(caseRecord.returnHolds) ? { ...caseRecord.returnHolds } : {};
        if (extra.refundHoldPostId === askPost.id && extra.refundHold !== false) {
          delete patchedReturnHolds[String(askPost.id)];
        }
        const patchedCase = {
          ...caseRecord,
          returnHolds: patchedReturnHolds,
          runs: (caseRecord.runs || []).map((r) =>
            r.id === askPost.sourceRunId
              ? { ...r, result: { ...(r.result || {}), peerActionFailure } }
              : r,
          ),
        };
        return arbitrateOriginConsult({
          patchedCase,
          originConsultSolicit,
          settledRun,
          peerActionFailure,
          askBroadcast: extra.broadcast ?? null,
          refundHoldPostId: extra.refundHoldPostId,
          refundHold: extra.refundHold,
        });
      }
      return {
        directive: makeWaitDirective(exitClass, reason, baseAnchor, extra),
        launchMeta: null,
        summary: { action: 'waiting', reason },
      };
    };

    const broadcastPost = existingBroadcast ?? getExistingGatherBroadcast(caseRecord, askPost.id);
    let repliesSnapshot = [];
    let bcDirective = null;

    if (broadcastPost) {
      repliesSnapshot = Array.isArray(broadcastPost.payload?.replies) ? broadcastPost.payload.replies : [];
      const alreadyReturned = (caseRecord.runs || []).some(
        (r) =>
          (r.triggerPostId === broadcastPost.id ||
            (r.input?.phase === 'ask_return' && r.input?.askPostId === askPost.id)) &&
          r.result?.returnHoldRestored !== true,
      );
      if (alreadyReturned) {
        return {
          directive: { refundHoldPostId: askPost.id, refundHold: true },
          launchMeta: null,
          summary: { action: 'refunded_duplicate_hold', broadcastPost },
        };
      }
    } else {
      const gather = evaluateGatherStatus(caseRecord, askPost, store);
      if (!gather.allRepliesPresent) {
        if (!gather.anyInFlight) {
          return waitOrDeferAskFailure('fault', 'peer_ask_incomplete', {
            refundHoldPostId: askPost.id,
            refundHold: true,
          });
        }
        return { directive: null, launchMeta: null, summary: { action: 'awaiting_more_peer_replies' } };
      }
      repliesSnapshot = buildGatherRepliesSnapshot(gather.replies);
      bcDirective = {
        refPostId: askPost.id,
        fromMember: null,
        toMembers: [askPost.fromMember],
        payload: {
          kind: 'ask_gather',
          askPostId: askPost.id,
          question: askPost.payload?.question || '',
          replyPostIds: gather.replies.map((p) => p.id),
          replies: repliesSnapshot,
        },
      };
      const firstActionErr = gather.replies.find((r) => r.payload?.actionError)?.payload?.actionError ?? null;
      if (firstActionErr) {
        const reason = resolveActionErrorReason(firstActionErr);
        return waitOrDeferAskFailure('needs_ruling', reason, {
          broadcast: bcDirective,
          refundHoldPostId: askPost.id,
          refundHold: true,
        });
      }
    }

    const returnMember = findCaseMember(caseRecord, askPost.fromMember);
    if (!returnMember) {
      return waitOrDeferAskFailure('fault', 'return_member_missing', {
        ...(bcDirective ? { broadcast: bcDirective } : {}),
        refundHoldPostId: askPost.id,
        refundHold: true,
      });
    }

    const returnAccess = askPost.payload?.returnAccess ?? returnMember.access;
    const returnPurpose = askPost.payload?.returnPurpose ?? returnMember.purpose;
    const ownedWt = findOwnedWorktree(caseRecord);
    const salonMeta = returnTc?.stage === 'salon_turn'
      ? {
          ...(Number.isSafeInteger(askPost.payload?.seatIndex) ? { seatIndex: askPost.payload.seatIndex } : {}),
          ...(Array.isArray(askPost.payload?.unanimousMembers) ? { unanimousMembers: [...askPost.payload.unanimousMembers] } : {}),
        }
      : {};
    const specRes = tryMakeRunSpec({
      caseRecord,
      triggerPost: broadcastPost ?? bcDirective,
      member: returnMember,
      phase: 'ask_return',
      turnContext: returnTc,
      accessOverride: returnAccess,
      purposeOverride: returnPurpose,
      workspaceId: returnAccess === 'write' ? (ownedWt?.id ?? askPost.payload?.returnWorkspaceId ?? null) : null,
      bindGatherPostIdToBroadcast: !broadcastPost,
      inputExtra: {
        askPostId: askPost.id,
        ...(broadcastPost ? { gatherPostId: broadcastPost.id } : {}),
        origPhase: askPost.payload?.returnPhase ?? null,
        ...(askPost.payload?.returnDeliveryPostId ? { deliveryPostId: askPost.payload.returnDeliveryPostId } : {}),
        ...salonMeta,
      },
    });
    if (!specRes.ok) {
      return waitOrDeferAskFailure('fault', specRes.reason, {
        ...(bcDirective ? { broadcast: bcDirective } : {}),
        refundHold: false,
      });
    }

    const deliveryPostId = askPost.payload?.returnDeliveryPostId ?? returnTc?.deliveryPostId ?? null;
    const deliveryPost = deliveryPostId ? getPostByIdInternal(caseRecord, deliveryPostId) : null;
    return {
      directive: {
        ...(bcDirective ? { broadcast: bcDirective } : {}),
        reserve: {
          ...(broadcastPost ? { triggerPostId: broadcastPost.id } : { useBroadcastPostId: true }),
          useReturnHoldPostId: askPost.id,
          runs: [specRes.spec],
        },
        refundHoldOnReserveFailure: false,
        ...(deferForActiveConsultSiblings
          ? {
              deferReserveFailureWhileActiveSiblings: true,
              peerActionKind: 'ask_peer',
              peerActionTargetRunId: askPost.sourceRunId,
            }
          : (isNonBlindConsultAsk && typeof arbitrateOriginConsult === 'function'
              ? {
                  peerActionKind: 'ask_peer',
                  peerActionTargetRunId: askPost.sourceRunId,
                  onReserveFailurePlan: (_reserveErr, txState) =>
                    arbitrateOriginConsult({
                      patchedCase: txState.caseRecord,
                      originConsultSolicit,
                      settledRun: txState.settledRun,
                      fromSavepointRollback: true,
                    }),
                }
              : {})),
        onReserveFailureExitFact: (reserveErr) =>
          buildReserveFailureExitFact(reserveErr, baseAnchor, 'return_reserve_failed'),
      },
      launchMeta: {
        kind: 'ask_return',
        replies: repliesSnapshot,
        deliveryPost,
        requireExistingWorkspace: returnAccess === 'write' && caseRecord.config?.workspace?.mode !== 'direct',
      },
      summary: { action: 'launched_ask_return' },
    };
  }

  function settlePendingReturnHoldsOnResume({ fresh, next, effectivePlan = null, resumeInput = null, controlPost = null }) {
    const holds = isPlainObject(fresh?.returnHolds) ? Object.entries(fresh.returnHolds) : [];
    const resumeMessage = typeof resumeInput?.message === 'string' && resumeInput.message.trim()
      ? resumeInput.message.trim()
      : null;
    const planTargets = Array.isArray(effectivePlan?.targetMembers) && effectivePlan.targetMembers.length > 0
      ? effectivePlan.targetMembers
      : (Array.isArray(resumeInput?.targetMembers) && resumeInput.targetMembers.length > 0
          ? resumeInput.targetMembers
          : null);
    const planAllowsWrite = effectivePlan ? effectivePlan.writesWorkspace === true : true;
    const isAnswerHumanResume = effectivePlan?.kind === 'answer_human';
    let launched = null;
    for (const [holdKey, rawHeld] of holds) {
      if (Number(rawHeld || 0) <= 0) continue;
      const askPostId = /^[1-9][0-9]*$/.test(holdKey) ? Number(holdKey) : null;
      const askPost = askPostId !== null ? getPostByIdInternal(fresh, askPostId) : null;
      if (!askPost || askPost.kind !== 'ask') {
        store.refundBudget({ caseId: fresh.id, amount: 0, holdPostId: holdKey, refundHold: true });
        continue;
      }
      const existingBc = getExistingGatherBroadcast(fresh, askPost.id);
      const gather = evaluateGatherStatus(fresh, askPost, store);
      if (existingBc || gather.allRepliesPresent) {
        if (next === 'continue') {
          if (launched || isAnswerHumanResume) continue;
          // 返航消费严格服从控制事务已确认的恢复计划（目标、轮次与写权限），绝不以旧 hold 覆盖新轮/异目标计划
          if (planTargets && (planTargets.length !== 1 || planTargets[0] !== askPost.fromMember)) {
            continue;
          }
          const askRound = Number(askPost.payload?.turnContext?.round);
          if (
            fresh.template === 'salon' &&
            Number.isSafeInteger(effectivePlan?.round) &&
            Number.isSafeInteger(askRound) &&
            askRound !== effectivePlan.round
          ) {
            continue;
          }
          const returnMember = findCaseMember(fresh, askPost.fromMember);
          const effectiveReturnAccess = askPost.payload?.returnAccess ?? returnMember?.access ?? 'read';
          if (effectiveReturnAccess === 'write' && !planAllowsWrite) {
            continue;
          }
          const latestForAsk = store.getCase(fresh.id, { viewer: 'internal_gather' });
          const planned = planAskGatherAndReturn({
            caseRecord: latestForAsk,
            askPost,
            existingBroadcast: existingBc,
          });
          if (planned.directive?.reserve) {
            const patchedRuns = planned.directive.reserve.runs.map((spec) => ({
              ...spec,
              input: {
                ...spec.input,
                ...(resumeMessage !== null ? { message: resumeMessage } : {}),
              },
            }));
            const bcToPublish = planned.directive.broadcast && !existingBc ? planned.directive.broadcast : null;
            const hasPriorBcAttempt = Boolean(
              existingBc &&
              (latestForAsk.runs || []).some((r) => r.triggerPostId === existingBc.id && r.memberId === askPost.fromMember),
            );
            const reserveTriggerPostId = hasPriorBcAttempt && controlPost?.id ? controlPost.id : existingBc?.id;
            try {
              const atomicRes = store.publishBroadcastAndReserve({
                caseId: latestForAsk.id,
                expectedSegment: latestForAsk.segment,
                expectedCaseState: 'running',
                broadcast: bcToPublish,
                reserve: {
                  ...(existingBc ? { triggerPostId: reserveTriggerPostId } : { useBroadcastPostId: true }),
                  useReturnHoldPostId: askPost.id,
                  runs: patchedRuns,
                },
                instanceId: getInstanceId(),
              });
              const createdBc = atomicRes.broadcastPost ?? existingBc;
              launched = {
                action: 'launched_ask_return',
                broadcastPost: createdBc,
                launchItems: materializeLaunchItems({
                  caseRecord: latestForAsk,
                  advanceResult: {
                    reservedRuns: atomicRes.reserved.runs,
                    triggerPost: createdBc,
                    broadcastPost: createdBc,
                  },
                  launchMeta: planned.launchMeta,
                }),
              };
            } catch (err) {
              if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
                return { action: 'stale', reason: err?.details?.reason || err.code };
              }
              if (!(err instanceof ContractError)) throw err;
              const reason = err?.details?.reason || err.code || 'return_reserve_failed';
              transitionCaseWaiting(latestForAsk, reason, {
                expectedSegment: latestForAsk.segment,
                exitFact: typeof planned.directive.onReserveFailureExitFact === 'function'
                  ? planned.directive.onReserveFailureExitFact({ code: err.code, reason, message: err.message })
                  : null,
              });
              return { action: 'waiting', reason };
            }
          } else {
            if (planned.directive?.broadcast && !existingBc) {
              store.publishBroadcast({
                caseId: latestForAsk.id,
                segment: latestForAsk.segment,
                ...planned.directive.broadcast,
              });
            }
            if (planned.directive?.refundHoldPostId !== undefined && planned.directive?.refundHold !== false) {
              store.refundBudget({
                caseId: latestForAsk.id,
                amount: 0,
                holdPostId: planned.directive.refundHoldPostId,
                refundHold: true,
              });
            }
            if (planned.directive?.transition?.state === 'waiting') {
              transitionCaseWaiting(latestForAsk, planned.directive.transition.reason, {
                expectedSegment: latestForAsk.segment,
                exitFact: planned.directive.transition.exitFact ?? null,
              });
              return { action: 'waiting', reason: planned.directive.transition.reason };
            }
          }
        } else {
          store.refundBudget({ caseId: fresh.id, amount: 0, holdPostId: askPost.id, refundHold: true });
        }
      } else if (!gather.anyInFlight || askPost.segment < fresh.segment) {
        store.refundBudget({ caseId: fresh.id, amount: 0, holdPostId: askPost.id, refundHold: true });
      }
    }
    return launched;
  }

  return { planAskGatherAndReturn, settlePendingReturnHoldsOnResume };
}
