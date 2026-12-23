// Case 状态推进器共享纯辅助与上下文工厂（Sidecar 层）：单向无环、零 store/adapters/mcp/ui 导入、零 I/O。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  compileCasePlan,
  createExitFact,
  isNewProtocolCase,
  isWritableMember,
  normalizeTurnContext,
  readSalonCarryMeta,
} from '../shared/protocol.mjs';
import { sanitizeReasonToken } from '../shared/validation.mjs';
import { findCaseMember } from './peer.mjs';

const RECOVERABLE_SPEC_ERROR_REASONS = Object.freeze(new Set([
  'worker_preset_missing',
  'worker_disabled',
  'hermes_memory_key_failed',
  'agy_snapshot_model_missing',
  'driver_unavailable',
  'driver_not_registered',
  'driver_param_unsupported',
  'capability_unsupported',
  'member_not_found',
  'worker_config_invalid',
]));

export { isNewProtocolCase, isWritableMember, readSalonCarryMeta };

/**
 * 统一统计逻辑返工周期（ask_return 与 handover 严格继承 cycle，绝不重复扣减 maxReworks）。
 */
export function summarizeReworkCycles(caseRecord) {
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  const cycles = new Set();
  let maxCycle = 0;
  let legacyCount = 0;
  for (const r of runs) {
    const tc = r?.input?.turnContext;
    if (tc?.stage === 'rework') {
      if (Number.isSafeInteger(tc.cycle) && tc.cycle >= 1) {
        cycles.add(tc.cycle);
        if (tc.cycle > maxCycle) maxCycle = tc.cycle;
      } else {
        legacyCount += 1;
      }
    } else if (!tc && r?.input?.phase === 'rework') {
      legacyCount += 1;
    }
  }
  return {
    used: cycles.size + legacyCount,
    maxCycle: Math.max(maxCycle, legacyCount),
  };
}

export function compilePlan(caseRecord) {
  return compileCasePlan(caseRecord, { strict: false });
}

/**
 * 为返工选取责任写者：review_loop 优先取最后有效交付者（须在 producers 内），否则回落 lead；绝不升格只读成员。
 */
export function resolveReworkProducer(caseRecord, plan, deliveryPost = null) {
  if (plan.kind === 'review_loop') {
    const fromId = deliveryPost?.fromMember ?? null;
    if (fromId && Array.isArray(plan.producers)) {
      const matched = plan.producers.find((m) => m.id === fromId);
      if (matched) return matched;
    }
    return plan.lead ?? null;
  }
  const pool = plan.kind === 'single'
    ? (plan.member ? [plan.member] : [])
    : (Array.isArray(plan.participants) ? plan.participants : (Array.isArray(caseRecord?.members) ? caseRecord.members : []));
  return (
    pool.find((m) => m?.role === 'author' && isWritableMember(m)) ??
    pool.find((m) => isWritableMember(m)) ??
    null
  );
}

export function isCaseWorktreeReusable(caseRecord) {
  const mode = caseRecord?.config?.workspace?.mode || 'direct';
  const workspaces = Array.isArray(caseRecord?.workspaces) ? caseRecord.workspaces : [];
  if (mode === 'direct') {
    return !workspaces.some((ws) => ws && ws.writerRunId !== null);
  }
  const ownedWt = workspaces.find((ws) => ws && ws.kind === 'worktree' && ws.ownerCaseId === caseRecord.id);
  return Boolean(ownedWt && ownedWt.writerRunId === null);
}

export function findOwnedWorktree(caseRecord) {
  return (caseRecord?.workspaces || []).find(
    (ws) => ws && ws.kind === 'worktree' && ws.ownerCaseId === caseRecord.id,
  ) ?? null;
}

/**
 * 单回合/ask_gather 动作错误原因解析（Sidecar 层）：
 * 保留 action_parse_incomplete、duplicate_action 与非畸形规则拒绝码（如 peer_not_authorized / blind_review_blocked），
 * 仅畸形语法错误收敛为 invalid_action；与 shared/protocol-plan.mjs#mapActionErrorCodeToReason 的多席齐卷收敛职责互补。
 */
export function resolveActionErrorReason(actionErr) {
  if (!actionErr) return 'action_rejected';
  if (actionErr.code === 'action_parse_incomplete' || actionErr.code === 'duplicate_action') {
    return actionErr.code;
  }
  return actionErr.malformed ? 'invalid_action' : (actionErr.code || 'action_rejected');
}

export function buildAnchor({
  stage,
  cycle = undefined,
  sourceRunId = undefined,
  deliveryPostId = undefined,
  solicitPostId = undefined,
  broadcastPostId = undefined,
  questionPostIds = undefined,
  askerMemberIds = undefined,
}) {
  const anchor = { stage };
  if (Number.isSafeInteger(cycle) && cycle >= 0) anchor.cycle = cycle;
  if (typeof sourceRunId === 'string' && sourceRunId.trim()) anchor.sourceRunId = sourceRunId.trim();
  if (Number.isSafeInteger(deliveryPostId) && deliveryPostId >= 1) anchor.deliveryPostId = deliveryPostId;
  if (Number.isSafeInteger(solicitPostId) && solicitPostId >= 1) anchor.solicitPostId = solicitPostId;
  if (Number.isSafeInteger(broadcastPostId) && broadcastPostId >= 1) anchor.broadcastPostId = broadcastPostId;
  if (Array.isArray(questionPostIds) && questionPostIds.length > 0) anchor.questionPostIds = questionPostIds;
  if (Array.isArray(askerMemberIds) && askerMemberIds.length > 0) anchor.askerMemberIds = askerMemberIds;
  return anchor;
}

export function makeWaitDirective(exitClass, reason, anchor, extra = {}) {
  const safeReason = sanitizeReasonToken(reason, 'waiting');
  return {
    ...extra,
    transition: {
      state: 'waiting',
      reason: safeReason,
      exitFact: createExitFact({
        class: exitClass,
        reason: safeReason,
        anchor,
      }),
    },
  };
}

/**
 * 统一由真实预留错误构造诚实 ExitFact（仅 budget_exhausted 落 needs_ruling，其余冲突/BUSY 落 fault/<actualReason>）。
 */
export function buildReserveFailureExitFact(reserveErr, anchor, defaultReason = 'reserve_failed') {
  const rawReason = reserveErr?.reason ?? reserveErr?.details?.reason ?? reserveErr?.code;
  const reason = sanitizeReasonToken(rawReason, defaultReason);
  return createExitFact({
    class: reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
    reason,
    anchor,
  });
}

export function isValidDeliveryPost(post) {
  return Boolean(post && post.kind === 'delivery' && post.payload?.isValidDelivery !== false);
}

export function getUnresolvedRunIds(caseRecord) {
  return Array.isArray(caseRecord?.unresolvedRunIds) ? caseRecord.unresolvedRunIds : [];
}

/**
 * 构建推进子模块共享运行时上下文（保持单向依赖，严禁在此吞没内部编程/契约错误）。
 */
export function createAdvanceContext({
  store,
  dispatcher,
  getInstanceId,
  transitionCaseWaiting,
  transitionCaseClosed,
  scheduleLaunchBatch,
  isRunStopping = () => false,
  isHandoverPending = () => false,
  markPendingHandoverEnd = () => {},
}) {
  function launchSingle(caseRecord, run, member, triggerPost, extra = {}) {
    scheduleLaunchBatch([{ caseRecord, run, member, triggerPost, ...extra }]);
  }

  function makeRunSpec({
    caseRecord = null,
    triggerPost = null,
    member,
    phase = null,
    turnContext = null,
    inputExtra = {},
    workspaceId = null,
    accessOverride = null,
    purposeOverride = null,
    dispatcherOverride = null,
    bindGatherPostIdToBroadcast = false,
    bindTurnContextBroadcastToBroadcast = false,
    publishingGatherSolicitPostId = null,
  }) {
    const d = dispatcherOverride ?? dispatcher;
    const adapter = d.resolveAdapterForMember(member);
    const effectiveAccess = accessOverride ?? member.access;
    const effectivePurpose = purposeOverride ?? member.purpose;
    const normalizedTc = turnContext ? normalizeTurnContext(turnContext) : undefined;
    const runInput = {
      ...(phase ? { phase } : {}),
      ...(normalizedTc ? { turnContext: normalizedTc } : {}),
      ...inputExtra,
    };
    const preKeys = caseRecord
      ? d.resolvePreStartExclusiveKeys({
          caseRecord,
          member: { ...member, access: effectiveAccess, purpose: effectivePurpose },
          run: { input: runInput, access: effectiveAccess, purpose: effectivePurpose, adapter },
          triggerPost,
          adapter,
          publishingGatherSolicitPostId,
        })
      : { sessionKey: null, memoryKey: null };
    return {
      memberId: member.id,
      purpose: effectivePurpose,
      access: effectiveAccess,
      adapter,
      workspaceId,
      sessionKey: preKeys.sessionKey,
      memoryKey: preKeys.memoryKey,
      ...(preKeys.binding ? { binding: preKeys.binding } : {}),
      executionSnapshot: d.buildSnapshotForMember(member, adapter),
      ...(bindGatherPostIdToBroadcast ? { bindGatherPostIdToBroadcast: true } : {}),
      ...(bindTurnContextBroadcastToBroadcast ? { bindTurnContextBroadcastToBroadcast: true } : {}),
      input: runInput,
    };
  }

  function tryMakeRunSpec(args) {
    try {
      return { ok: true, spec: makeRunSpec(args) };
    } catch (err) {
      const bizReason = err instanceof ContractError ? err.details?.reason : null;
      if (bizReason && RECOVERABLE_SPEC_ERROR_REASONS.has(bizReason)) {
        return {
          ok: false,
          reason: sanitizeReasonToken(bizReason, 'worker_preset_missing'),
          message: err.message || '构建运行规格失败（预设或驱动不可用）。',
        };
      }
      throw err;
    }
  }

  function tryMakeRunSpecs(items) {
    const specs = [];
    for (const item of items) {
      const res = tryMakeRunSpec(item);
      if (!res.ok) return res;
      specs.push(res.spec);
    }
    return { ok: true, specs };
  }

  function reserveRunsOrWait({
    caseRecord,
    triggerPostId = null,
    triggerPost = null,
    expectedSegment = caseRecord.segment,
    runs,
    useReturnHoldPostId = null,
    defaultReason = 'reserve_failed',
    exitAnchor = null,
    rethrow = false,
  }) {
    try {
      const reserved = store.reserveRuns({
        caseId: caseRecord.id,
        segment: expectedSegment,
        ...(triggerPost !== null ? { triggerPost } : { triggerPostId }),
        expectedCaseState: 'running',
        expectedSegment,
        runs,
        instanceId: getInstanceId(),
        ...(useReturnHoldPostId !== null ? { useReturnHoldPostId } : {}),
      });
      return { ok: true, reserved };
    } catch (err) {
      const isStale = err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL;
      const reason = sanitizeReasonToken(err?.details?.reason || err?.code, defaultReason);
      if (!isStale) {
        const exitFact = exitAnchor
          ? buildReserveFailureExitFact({ reason, code: err?.code }, exitAnchor, defaultReason)
          : null;
        transitionCaseWaiting(caseRecord, reason, { expectedSegment, exitFact });
      }
      if (rethrow) throw err;
      return { ok: false, stale: isStale, reason, err };
    }
  }

  function getPostByIdInternal(_caseRecord, postId) {
    if (postId === null || postId === undefined) return null;
    return store.posts.getPostById(postId, { viewer: 'internal_gather' });
  }

  function getExistingGatherBroadcast(_caseRecord, refPostId) {
    if (refPostId === null || refPostId === undefined) return null;
    return store.posts.getGatherBroadcastForSolicit(refPostId);
  }

  function getLatestBroadcastPost(caseRecord) {
    return store.posts.findLatestPostByCaseAndKind(caseRecord.id, 'broadcast', { viewer: 'internal_gather' });
  }

  function getLatestControlPost(caseRecord) {
    return store.posts.findLatestPostByCaseAndKind(caseRecord.id, 'control', { viewer: 'internal_gather' });
  }

  /**
   * 统一 Sidecar 广播并转 waiting 路径（两步短事务、禁嵌套事务），自动补齐退出锚点 broadcastPostId。
   */
  function publishBroadcastAndWait({
    caseRecord,
    broadcast,
    reason,
    exitFact = null,
    expectedSegment = caseRecord.segment,
  }) {
    const bcRes = store.publishBroadcast({
      caseId: caseRecord.id,
      segment: caseRecord.segment,
      ...broadcast,
    });
    const finalFact = exitFact && exitFact.anchor?.broadcastPostId === undefined
      ? createExitFact({ ...exitFact, anchor: { ...exitFact.anchor, broadcastPostId: bcRes.post.id } })
      : exitFact;
    transitionCaseWaiting(caseRecord, reason, {
      expectedSegment,
      exitFact: finalFact,
    });
    return bcRes;
  }

  function collectPublishedSalonReplies(caseRecord, { latestBc = null, latestReply = null } = {}) {
    const byId = new Map();
    const pushIfPublic = (p) => {
      if (!p || p.hidden === true || p.blindPending === true) return;
      const key = p.id ?? p.postId;
      if (key !== undefined && key !== null) {
        if (!byId.has(key)) byId.set(key, p);
      } else {
        byId.set(`anon-${byId.size}`, p);
      }
    };
    if (Array.isArray(latestBc?.payload?.replies)) {
      for (const r of latestBc.payload.replies) pushIfPublic(r);
    }
    const allReplies = store.posts.listPostsByCaseAndKind(caseRecord.id, 'reply', { viewer: 'external' });
    for (const r of allReplies) pushIfPublic(r);
    if (latestReply && latestReply.kind === 'reply') {
      const projectedLatest =
        latestReply.id !== undefined && latestReply.id !== null
          ? store.posts.getPostById(latestReply.id, { viewer: 'external' })
          : latestReply;
      pushIfPublic(projectedLatest);
    }
    return [...byId.values()].sort((a, b) => Number(a.id ?? a.postId ?? 0) - Number(b.id ?? b.postId ?? 0));
  }

  function materializeLaunchItems({ caseRecord, advanceResult, launchMeta }) {
    if (!launchMeta || !Array.isArray(advanceResult?.reservedRuns) || advanceResult.reservedRuns.length === 0) {
      return [];
    }
    const triggerPost = advanceResult.triggerPost ?? advanceResult.broadcastPost ?? null;
    return advanceResult.reservedRuns.map((run) => {
      const rawMember = findCaseMember(caseRecord, run.memberId);
      const effectiveMember = rawMember && run.access === 'write'
        ? { ...rawMember, purpose: run.purpose || 'implement', access: 'write' }
        : rawMember;
      return {
        caseRecord,
        run,
        member: effectiveMember,
        triggerPost,
        ...(launchMeta.deliveryPost ? { deliveryPost: launchMeta.deliveryPost } : {}),
        ...(Array.isArray(launchMeta.replies) ? { replies: launchMeta.replies } : {}),
        ...(launchMeta.requireExistingWorkspace ? { requireExistingWorkspace: true } : {}),
      };
    });
  }

  function planLaunchBlindReview({ caseRecord, plan, deliveryPost, cycle, sourceRunId }) {
    const reviewers = Array.isArray(plan.reviewers) ? plan.reviewers : [];
    const anchor = buildAnchor({
      stage: 'review',
      cycle,
      sourceRunId,
      deliveryPostId: deliveryPost?.id ?? caseRecord.currentV ?? undefined,
    });
    if (caseRecord.template === 'review_loop') {
      const effectiveValidDelivery = isValidDeliveryPost(deliveryPost)
        ? deliveryPost
        : (deliveryPost === null && Number.isSafeInteger(caseRecord.currentV) && caseRecord.currentV >= 1
            ? getPostByIdInternal(caseRecord, caseRecord.currentV)
            : null);
      if (!isValidDeliveryPost(effectiveValidDelivery)) {
        return {
          directive: makeWaitDirective('needs_ruling', 'delivery_missing', anchor),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'delivery_missing' },
        };
      }
      deliveryPost = effectiveValidDelivery;
    }
    if (reviewers.length === 0) {
      return {
        directive: makeWaitDirective('fault', 'reviewers_missing', anchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'reviewers_missing' },
      };
    }
    if (caseRecord.remainingRuns < reviewers.length) {
      return {
        directive: makeWaitDirective('needs_ruling', 'budget_exhausted', anchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'budget_exhausted' },
      };
    }
    const deliveryPostId = deliveryPost?.id ?? caseRecord.currentV ?? null;
    const tc = {
      stage: 'review',
      ...(Number.isSafeInteger(cycle) && cycle >= 0 ? { cycle } : {}),
      ...(deliveryPostId ? { deliveryPostId } : {}),
    };
    const solicitSpec = {
      kind: 'solicit',
      fromMember: null,
      toMembers: reviewers.map((m) => m.id),
      refPostId: deliveryPostId,
      payload: {
        independentReview: true,
        phase: 'review',
        deliveryPostId,
        turnContext: tc,
      },
    };
    const specsRes = tryMakeRunSpecs(
      reviewers.map((m) => ({
        caseRecord,
        triggerPost: solicitSpec,
        member: m,
        phase: 'review',
        turnContext: tc,
        accessOverride: 'read',
        purposeOverride: 'review',
      })),
    );
    if (!specsRes.ok) {
      return {
        directive: makeWaitDirective('fault', specsRes.reason, anchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: specsRes.reason },
      };
    }
    return {
      directive: {
        reserve: {
          triggerPost: solicitSpec,
          runs: specsRes.specs,
        },
        onReserveFailureExitFact: (reserveErr) =>
          buildReserveFailureExitFact(reserveErr, anchor),
      },
      launchMeta: { kind: 'review', deliveryPost },
      summary: { action: 'launched_review' },
    };
  }

  function buildSalonTurnDirective({ caseRecord, plan, settledRun, settledPost, triggerPost, originTc, currentAnchor, carryUnanimous }) {
    const participants = plan.participants;
    const { seatIndex: carriedIdx } = readSalonCarryMeta(settledRun, triggerPost);
    const foundIdx = participants.findIndex((m) => m.id === settledRun.memberId);
    const curSeatIdx = carriedIdx !== null ? carriedIdx : (foundIdx >= 0 ? foundIdx : 0);
    const isRoundWrap = curSeatIdx + 1 >= participants.length;
    const nextSeatIdx = (curSeatIdx + 1) % participants.length;
    const curRound = Number(originTc.round ?? triggerPost?.payload?.round ?? 1);
    const nextRound = isRoundWrap ? curRound + 1 : curRound;
    const nextUnanimous = isRoundWrap ? [] : carryUnanimous;

    if (plan.maxRounds !== null && nextRound > plan.maxRounds) {
      return {
        directive: makeWaitDirective('needs_ruling', 'max_rounds_reached', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'max_rounds_reached' },
      };
    }
    const nextMember = participants[nextSeatIdx];
    const latestBc = getLatestBroadcastPost(caseRecord);
    const publishedReplies = collectPublishedSalonReplies(caseRecord, { latestBc, latestReply: settledPost });
    const solicitSpec = {
      kind: 'solicit',
      fromMember: null,
      toMembers: [nextMember.id],
      refPostId: settledPost?.id ?? null,
      payload: {
        independentReview: false,
        phase: 'salon_turn',
        round: nextRound,
        seatIndex: nextSeatIdx,
        unanimousMembers: nextUnanimous,
        ...(latestBc ? { gatherPostId: latestBc.id } : {}),
        ...(settledPost?.kind === 'reply' ? { prevReplyPostId: settledPost.id } : {}),
      },
    };
    const specRes = tryMakeRunSpec({
      caseRecord,
      triggerPost: solicitSpec,
      member: nextMember,
      phase: 'salon_turn',
      turnContext: {
        stage: 'salon_turn',
        round: nextRound,
        ...(latestBc ? { broadcastPostId: latestBc.id } : {}),
      },
      accessOverride: 'read',
      inputExtra: {
        seatIndex: nextSeatIdx,
        unanimousMembers: nextUnanimous,
      },
    });
    if (!specRes.ok) {
      return {
        directive: makeWaitDirective('fault', specRes.reason, currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: specRes.reason },
      };
    }
    return {
      directive: {
        reserve: {
          triggerPost: solicitSpec,
          runs: [specRes.spec],
        },
        onReserveFailureExitFact: (reserveErr) =>
          buildReserveFailureExitFact(reserveErr, currentAnchor),
      },
      launchMeta: {
        kind: 'salon_turn',
        replies: publishedReplies,
      },
      summary: { action: 'launched_salon_turn' },
    };
  }

  return {
    store,
    dispatcher,
    getInstanceId,
    transitionCaseWaiting,
    transitionCaseClosed,
    scheduleLaunchBatch,
    isRunStopping,
    isHandoverPending,
    markPendingHandoverEnd,
    launchSingle,
    makeRunSpec,
    tryMakeRunSpec,
    tryMakeRunSpecs,
    reserveRunsOrWait,
    getPostByIdInternal,
    getExistingGatherBroadcast,
    getLatestBroadcastPost,
    getLatestControlPost,
    publishBroadcastAndWait,
    collectPublishedSalonReplies,
    materializeLaunchItems,
    planLaunchBlindReview,
    buildSalonTurnDirective,
  };
}
