// Worker 直连编排模块（Sidecar 层）：回合末 ovsr-action（ask_peer / handover / ask_human / complete）协调与轮内 peer-ask 组合导出。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  PEER_MAX_DEPTH,
  canAsk,
  canHandover,
  checkPeerActionDepth,
  computeActionBudgetCost,
  getPeerCallDepth,
  parseOvsrAction,
} from '../shared/peer.mjs';
import { isActiveRunStatus, isPlainObject, isProtocolStage } from '../shared/primitives.mjs';
import { compileCasePlan, inheritTurnContext, normalizeTurnContext } from '../shared/protocol.mjs';
import {
  DEFAULT_INLINE_PEER_TIMEOUT_MS,
  createInlinePeerAskCoordinator,
} from './peer-inline.mjs';

/**
 * 盲审直连阻断判定：优先读取实时阻断态 caseRecord.blockingBlind.blocked（仅 in_flight / ready_to_publish 阻断，
 * 已 failed_incomplete 永久封存的旧盲审不再禁言直连），向下兼容旧 mock 的 blindReviewPending。
 */
export function isBlindReviewPairBlocked({ caseRecord, independentReviewActive = null }) {
  if (typeof independentReviewActive === 'boolean') return independentReviewActive;
  if (typeof caseRecord?.blockingBlind?.blocked === 'boolean') {
    return caseRecord.blockingBlind.blocked;
  }
  return Boolean(caseRecord?.blindReviewPending);
}

/**
 * 轮内单工具 ask_peer 静态门禁校验（不依赖异步探测的驱动能力）。
 */
export function checkInlinePeerStaticGate({
  caseRecord = null,
  member = null,
  workerPreset = null,
  blindReviewActive = false,
} = {}) {
  if (caseRecord?.config?.peerMode !== 'inline') {
    return { enabled: false, reason: 'inline_peer_disabled' };
  }
  if (blindReviewActive) {
    return { enabled: false, reason: 'blind_review_blocked' };
  }
  if (member?.inlinePeer === false) {
    return { enabled: false, reason: 'member_inline_peer_disabled' };
  }
  if (workerPreset?.inlinePeer !== true) {
    return { enabled: false, reason: 'inline_peer_disabled' };
  }
  return { enabled: true, reason: null };
}

/**
 * 轮内单工具 ask_peer 驱动能力校验（严格要求可靠程序中断与 inlinePeer 能力）。
 */
export function checkInlinePeerDriverCaps(driverCaps = null) {
  if (!driverCaps?.stop || driverCaps.stop === 'external') {
    return { enabled: false, reason: 'driver_not_interruptible' };
  }
  if (driverCaps?.inlinePeer !== true) {
    return { enabled: false, reason: 'inline_peer_unsupported' };
  }
  return { enabled: true, reason: null };
}

/**
 * 轮内单工具 ask_peer 启用判定单一真相源（供 case-dispatch 与外部测试复用）。
 * - 组合静态门禁（checkInlinePeerStaticGate）与驱动能力校验（checkInlinePeerDriverCaps）；
 * - requireCanAsk=true 时额外校验深度未达上限（排除 ask_reply / triggerPost.kind==='ask'）与 member.canAsk 非空。
 */
export function isInlinePeerEnabledForMember({
  caseRecord = null,
  member = null,
  workerPreset = null,
  driverCaps = null,
  blindReviewActive = false,
  peerDepth = null,
  run = null,
  triggerPost = null,
  requireCanAsk = true,
} = {}) {
  const staticGate = checkInlinePeerStaticGate({
    caseRecord,
    member,
    workerPreset,
    blindReviewActive,
  });
  if (!staticGate.enabled) return staticGate;

  const capsGate = checkInlinePeerDriverCaps(driverCaps);
  if (!capsGate.enabled) return capsGate;

  if (requireCanAsk) {
    const effectivePeerDepth =
      Number.isSafeInteger(peerDepth) && peerDepth >= 0
        ? peerDepth
        : (Number.isSafeInteger(run?.input?.peerDepth) && run.input.peerDepth >= 0
            ? run.input.peerDepth
            : getPeerCallDepth(triggerPost));
    const phase = run?.input?.phase ?? triggerPost?.payload?.phase ?? null;
    if (effectivePeerDepth >= PEER_MAX_DEPTH || phase === 'ask_reply' || triggerPost?.kind === 'ask') {
      return { enabled: false, reason: 'peer_depth_exceeded' };
    }
    if (!Array.isArray(member?.canAsk) || member.canAsk.length === 0) {
      return { enabled: false, reason: 'no_ask_targets' };
    }
  }
  return { enabled: true, reason: null };
}

/**
 * 判断某目标成员在当前委托内是否正处于活跃执行中。
 */
export function isMemberBusyInCase(caseRecord, memberId, { excludeRunId = null } = {}) {
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  for (const r of runs) {
    if (!r || r.memberId !== memberId) continue;
    if (excludeRunId && r.id === excludeRunId) continue;
    if (isActiveRunStatus(r.status)) return r;
  }
  return null;
}

/**
 * 从委托成员名册查找成员定义。
 */
export function findCaseMember(caseRecord, memberId) {
  const members = Array.isArray(caseRecord?.members) ? caseRecord.members : [];
  return members.find((m) => m && m.id === memberId) ?? null;
}

/**
 * 提取某 Run 触发帖对应的直连深度。
 */
export function resolveRunPeerDepth(triggerPost, run = null) {
  const fromInput = run?.input?.peerDepth;
  if (Number.isSafeInteger(fromInput) && fromInput >= 0) return fromInput;
  return getPeerCallDepth(triggerPost);
}

/**
 * 解析并校验回合末 ovsr-action（保留 rawReport 原文与畸形/拒绝原因）。
 */
export function evaluateEndTurnAction({
  caseRecord,
  run,
  rawReport,
  triggerPost,
  posts = null,
  requireBlock = false,
  independentReviewActive = null,
}) {
  const parsed = parseOvsrAction(rawReport, { requireBlock });
  const currentDepth = resolveRunPeerDepth(triggerPost, run);
  const blindBlocked = isBlindReviewPairBlocked({ caseRecord, posts, independentReviewActive });

  if (!parsed.ok) {
    return {
      ok: false,
      malformed: true,
      hasAction: parsed.hasAction,
      executed: false,
      code: parsed.code,
      reason: parsed.message,
      bodyText: parsed.bodyText,
      rawReport: parsed.rawReport,
      action: null,
      currentDepth,
      blindBlocked,
    };
  }

  const action = parsed.action;
  if (action.action === 'complete' || action.action === 'ask_human') {
    return {
      ok: true,
      malformed: false,
      hasAction: parsed.hasAction,
      executed: true,
      code: null,
      reason: null,
      bodyText: parsed.bodyText,
      rawReport: parsed.rawReport,
      action,
      budgetCost: computeActionBudgetCost(action),
      currentDepth,
      blindBlocked,
    };
  }

  // 深度固定为 1：答疑者不可再发起 ask_peer / handover
  const depthCheck = checkPeerActionDepth(action.action, currentDepth, PEER_MAX_DEPTH);
  if (!depthCheck.allowed) {
    return {
      ok: false,
      malformed: false,
      hasAction: true,
      executed: false,
      code: depthCheck.code,
      reason: depthCheck.reason,
      bodyText: parsed.bodyText,
      rawReport: parsed.rawReport,
      action,
      currentDepth,
      blindBlocked,
    };
  }

  if (action.action === 'ask_peer') {
    const auth = canAsk(caseRecord.members, run.memberId, action.to, {
      independentReviewActive: blindBlocked,
    });
    if (!auth.allowed) {
      const firstDenied = auth.denied[0];
      return {
        ok: false,
        malformed: false,
        hasAction: true,
        executed: false,
        code: firstDenied?.code || 'peer_not_authorized',
        reason: auth.denied.map((d) => d.reason).join('；'),
        denied: auth.denied,
        bodyText: parsed.bodyText,
        rawReport: parsed.rawReport,
        action,
        currentDepth,
        blindBlocked,
      };
    }
    return {
      ok: true,
      malformed: false,
      hasAction: true,
      executed: true,
      code: null,
      reason: null,
      bodyText: parsed.bodyText,
      rawReport: parsed.rawReport,
      action,
      budgetCost: computeActionBudgetCost(action),
      currentDepth,
      blindBlocked,
    };
  }

  if (action.action === 'handover') {
    const auth = canHandover(caseRecord.members, run.memberId, action.to, {
      independentReviewActive: blindBlocked,
    });
    if (!auth.allowed) {
      return {
        ok: false,
        malformed: false,
        hasAction: true,
        executed: false,
        code: auth.code,
        reason: auth.reason,
        bodyText: parsed.bodyText,
        rawReport: parsed.rawReport,
        action,
        currentDepth,
        blindBlocked,
      };
    }
    return {
      ok: true,
      malformed: false,
      hasAction: true,
      executed: true,
      code: null,
      reason: null,
      bodyText: parsed.bodyText,
      rawReport: parsed.rawReport,
      action,
      budgetCost: computeActionBudgetCost(action),
      currentDepth,
      blindBlocked,
    };
  }

  return {
    ok: false,
    malformed: true,
    hasAction: parsed.hasAction,
    executed: false,
    code: 'unsupported_action',
    reason: `不支持的动作类型：${String(action.action)}`,
    bodyText: parsed.bodyText,
    rawReport: parsed.rawReport,
    action,
    currentDepth,
    blindBlocked,
  };
}

/**
 * 计算 review_loop 自动生产期（implement / 新协议 rework）必须为后续盲审保留的预算底线。
 */
export function computeReviewBudgetFloor(caseRecord, run) {
  if (caseRecord?.template !== 'review_loop') return 0;
  const plan = compileCasePlan(caseRecord, { strict: false });
  if (plan.kind !== 'review_loop') return 0;
  const stage = run?.input?.turnContext?.stage ?? run?.input?.phase ?? null;
  if (stage === 'implement' || (stage === 'rework' && !plan.legacyPauseAfterRework)) {
    return plan.reviewers.length;
  }
  return 0;
}

/**
 * 解析当前 Run 对应的规范化 TurnContext（若缺少则按模板/phase 安全补齐）。
 */
export function resolveOriginTurnContext(caseRecord, run, triggerPost = null) {
  const triggerSolicitId =
    triggerPost?.kind === 'solicit' && Number.isSafeInteger(triggerPost.id) && triggerPost.id >= 1
      ? triggerPost.id
      : null;
  if (isPlainObject(run?.input?.turnContext)) {
    try {
      const normalized = normalizeTurnContext(run.input.turnContext);
      if (triggerSolicitId !== null && normalized.solicitPostId === undefined) {
        return normalizeTurnContext({ ...normalized, solicitPostId: triggerSolicitId });
      }
      return normalized;
    } catch {}
  }
  const phase = run?.input?.phase ?? triggerPost?.payload?.phase ?? null;
  let stage;
  if (isProtocolStage(phase)) {
    stage = phase;
  } else if (caseRecord?.template === 'single') {
    stage = 'single';
  } else if (caseRecord?.template === 'consult') {
    stage = 'consult';
  } else if (caseRecord?.template === 'salon') {
    stage = triggerPost?.payload?.independentReview === true ? 'salon_blind' : 'salon_turn';
  } else if (run?.access === 'write') {
    stage = 'implement';
  } else {
    stage = 'review';
  }
  const raw = { stage };
  if (Number.isSafeInteger(run?.input?.cycle) && run.input.cycle >= 0) raw.cycle = run.input.cycle;
  const round = triggerPost?.payload?.round ?? run?.input?.round;
  if (Number.isSafeInteger(round) && round >= 1) raw.round = round;
  const deliveryPostId = run?.input?.deliveryPostId ?? triggerPost?.payload?.deliveryPostId;
  if (Number.isSafeInteger(deliveryPostId) && deliveryPostId >= 1) raw.deliveryPostId = deliveryPostId;
  if (triggerSolicitId !== null) raw.solicitPostId = triggerSolicitId;
  const broadcastPostId = run?.input?.gatherPostId ?? triggerPost?.payload?.gatherPostId;
  if (Number.isSafeInteger(broadcastPostId) && broadcastPostId >= 1) raw.broadcastPostId = broadcastPostId;
  return normalizeTurnContext(raw);
}

function readSalonCarryMeta(run, triggerPost = null) {
  const out = {};
  const seatIndex = Number.isSafeInteger(run?.input?.seatIndex)
    ? run.input.seatIndex
    : (Number.isSafeInteger(triggerPost?.payload?.seatIndex) ? triggerPost.payload.seatIndex : null);
  if (seatIndex !== null) out.seatIndex = seatIndex;
  const rawUnanimous = Array.isArray(run?.input?.unanimousMembers)
    ? run.input.unanimousMembers
    : (Array.isArray(triggerPost?.payload?.unanimousMembers) ? triggerPost.payload.unanimousMembers : null);
  if (rawUnanimous) out.unanimousMembers = [...rawUnanimous];
  return out;
}

/**
 * 纯函数构建回合末 ask_peer 预留指令（供单事务 commitRunSettlementAndAdvance 使用）。
 */
export function planEndTurnAskPeerDirective({
  dispatcher,
  caseRecord,
  run,
  evaluation,
  triggerPost = null,
}) {
  const action = evaluation.action;
  const targets = action.to;
  const cost = evaluation.budgetCost ?? computeActionBudgetCost(action);

  for (const targetId of targets) {
    const busyRun = isMemberBusyInCase(caseRecord, targetId);
    if (busyRun) {
      return {
        ok: false,
        code: 'target_busy',
        reason: `目标成员 ${targetId} 当前正在执行（${busyRun.id}），拒绝排队或自动换人。`,
        conflictingRunId: busyRun.id,
      };
    }
  }

  const reviewerFloor = computeReviewBudgetFloor(caseRecord, run);
  const requiredBudget = cost.total + reviewerFloor;
  if (Number.isSafeInteger(caseRecord.remainingRuns) && caseRecord.remainingRuns < requiredBudget) {
    return {
      ok: false,
      code: 'budget_exhausted',
      reason: reviewerFloor > 0
        ? `ask_peer 需预留 ${cost.total} 次且须保留 ${reviewerFloor} 次复审底线（共需 ${requiredBudget}，当前剩余 ${caseRecord.remainingRuns}）。`
        : `ask_peer 需预留 ${cost.total} 次预算（当前剩余 ${caseRecord.remainingRuns}）。`,
      reservedForReview: reviewerFloor,
      remainingRuns: caseRecord.remainingRuns,
      needed: requiredBudget,
    };
  }

  const originTurnContext = resolveOriginTurnContext(caseRecord, run, triggerPost);
  const askReplyTurnContext = inheritTurnContext(originTurnContext, {
    via: 'ask_reply',
    originRunId: run.id,
  });
  const salonMeta = originTurnContext.stage === 'salon_turn' ? readSalonCarryMeta(run, triggerPost) : {};

  let runSpecs;
  try {
    runSpecs = targets.map((targetId) => {
      const member = findCaseMember(caseRecord, targetId);
      if (!member) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `目标成员不在名册中：${targetId}`,
          { reason: 'member_not_found' },
        );
      }
      const adapter = dispatcher ? dispatcher.resolveAdapterForMember(member) : member.adapter;
      const askInput = {
        phase: 'ask_reply',
        turnContext: askReplyTurnContext,
        inline: false,
        question: action.question,
        refs: action.refs ?? [],
        peerDepth: (evaluation.currentDepth ?? 0) + 1,
        fromMember: run.memberId,
      };
      const preKeys = typeof dispatcher?.resolvePreStartExclusiveKeys === 'function'
        ? dispatcher.resolvePreStartExclusiveKeys({
            caseRecord,
            member: { ...member, access: 'read', purpose: member.purpose === 'review' ? 'review' : 'research' },
            run: { input: askInput, access: 'read', adapter },
            adapter,
          })
        : null;
      return {
        memberId: targetId,
        purpose: member.purpose === 'review' ? 'review' : 'research',
        access: 'read',
        adapter,
        ...(preKeys ? { sessionKey: preKeys.sessionKey, memoryKey: preKeys.memoryKey } : {}),
        executionSnapshot: dispatcher?.buildSnapshotForMember(member, adapter) ?? undefined,
        input: askInput,
      };
    });
  } catch (err) {
    return {
      ok: false,
      code: err?.details?.reason || err?.code || 'worker_preset_missing',
      reason: err?.message || '目标成员预设或驱动解析失败。',
    };
  }

  return {
    ok: true,
    cost,
    reviewerFloor,
    reserve: {
      triggerPost: {
        kind: 'ask',
        fromMember: run.memberId,
        toMembers: targets,
        refPostId: run.triggerPostId,
        sourceRunId: run.id,
        inputPostIdField: 'askPostId',
        payload: {
          inline: false,
          question: action.question,
          refs: action.refs ?? [],
          peerDepth: (evaluation.currentDepth ?? 0) + 1,
          returnMemberId: run.memberId,
          returnAccess: run.access,
          returnPurpose: run.purpose,
          returnWorkspaceId: run.workspaceId ?? null,
          returnPhase: run.input?.phase ?? null,
          turnContext: originTurnContext,
          ...(run.input?.gatherPostId ? { returnGatherPostId: run.input.gatherPostId } : {}),
          ...(run.input?.deliveryPostId ? { returnDeliveryPostId: run.input.deliveryPostId } : {}),
          ...salonMeta,
        },
      },
      runs: runSpecs,
      returnHoldCount: cost.returnHold,
    },
  };
}

/**
 * 执行已通过规则校验的回合末 handover（须在前任停稳并释放写占位后调用）：
 * - 预算 1 次；
 * - 若目标为写成员且 Case 处于 worktree / reuse 模式，显式重挂原工作树保留未提交改动。
 */
export async function reserveEndTurnHandover({
  store,
  dispatcher,
  caseRecord,
  run,
  evaluation,
  instanceId,
  isStopping = null,
  triggerPost = null,
}) {
  const action = evaluation.action;
  const targetId = action.to;
  if (Array.isArray(caseRecord?.unresolvedRunIds) && caseRecord.unresolvedRunIds.length > 0) {
    return {
      ok: false,
      code: 'unresolved_runs',
      reason: '存在未释放的 unknown 运行占位，拒绝交棒重派；请先执行 release。',
    };
  }

  const targetMember = findCaseMember(caseRecord, targetId);
  if (!targetMember) {
    return { ok: false, code: 'member_not_found', reason: `交棒目标不在名册中：${targetId}` };
  }

  // 交棒严格受源 Run 实际写权限约束：只读 Run 严禁通过 handover 将目标升格为写 Run
  const sourceIsReadOnly = run.access === 'read';
  const targetAccess = sourceIsReadOnly ? 'read' : targetMember.access;
  const targetPurpose =
    sourceIsReadOnly && targetMember.purpose === 'implement'
      ? 'research'
      : targetMember.purpose;
  const effectiveTargetMember = { ...targetMember, access: targetAccess, purpose: targetPurpose };

  const preOriginTurnContext = resolveOriginTurnContext(caseRecord, run, triggerPost);
  if (
    caseRecord.template === 'review_loop' &&
    !sourceIsReadOnly &&
    (preOriginTurnContext.stage === 'implement' || preOriginTurnContext.stage === 'rework' || run.access === 'write')
  ) {
    const plan = compileCasePlan(caseRecord, { strict: false });
    const isAllowedProducer =
      plan.kind === 'review_loop' &&
      Array.isArray(plan.producers) &&
      plan.producers.some((m) => m.id === targetId);
    if (!isAllowedProducer || targetMember.access !== 'write') {
      return {
        ok: false,
        code: 'handover_target_not_writable',
        reason: `review_loop 生产期仅允许向可写生产者交棒，拒绝交棒给只读或非生产者成员：${targetId}`,
      };
    }
  }

  const reviewerFloor = computeReviewBudgetFloor(caseRecord, run);
  const requiredBudget = 1 + reviewerFloor;
  if (caseRecord.remainingRuns < requiredBudget) {
    return {
      ok: false,
      code: 'budget_exhausted',
      reason: reviewerFloor > 0
        ? `handover 需要 1 次预算且须保留 ${reviewerFloor} 次复审底线（共需 ${requiredBudget}，当前剩余 ${caseRecord.remainingRuns}）。`
        : `handover 需要 1 次预算，当前剩余 ${caseRecord.remainingRuns}。`,
    };
  }

  const busyRun = isMemberBusyInCase(caseRecord, targetId);
  if (busyRun) {
    return {
      ok: false,
      code: 'target_busy',
      reason: `交棒目标成员 ${targetId} 当前正在执行（${busyRun.id}），拒绝排队或自动换人。`,
      conflictingRunId: busyRun.id,
    };
  }

  const freshWsOwner = (caseRecord.workspaces || []).find((ws) => ws.writerRunId !== null);
  if (targetAccess === 'write' && freshWsOwner) {
    return {
      ok: false,
      code: 'workspace_busy',
      reason: `工作树 ${freshWsOwner.checkoutRoot} 仍被 ${freshWsOwner.writerRunId} 占用，前任尚未停稳释锁，拒绝交棒。`,
    };
  }

  let adapter = effectiveTargetMember.adapter;
  let executionSnapshot;
  let workspaceInfo = null;
  try {
    adapter = dispatcher ? dispatcher.resolveAdapterForMember(effectiveTargetMember) : effectiveTargetMember.adapter;
    executionSnapshot = dispatcher?.buildSnapshotForMember(effectiveTargetMember, adapter) ?? undefined;
    if (dispatcher) {
      const hasImages = Array.isArray(caseRecord.config?.imagePaths) && caseRecord.config.imagePaths.length > 0;
      const wsMode = caseRecord.config?.workspace?.mode;
      await dispatcher.checkDriverForMember({
        member: effectiveTargetMember,
        request: {
          supportsWorktree:
            targetAccess === 'write' && (wsMode === 'worktree' || wsMode === 'reuse'),
          ...(hasImages ? { supportsImages: true } : {}),
        },
      });
      if (targetAccess === 'write') {
        workspaceInfo = await dispatcher.prepareWorkspaceBeforeReserve({
          caseRecord,
          member: effectiveTargetMember,
          requireExisting: true,
          expectedSegment: run.segment,
        });
      }
    }
  } catch (err) {
    return {
      ok: false,
      code: err?.details?.reason || err?.code || 'handover_prepare_failed',
      reason: err?.message || '交棒前置核验失败。',
    };
  }

  // P1-9：异步探测/重挂返回后、交棒帖落账与目标 Run 预留前再次核验父 Run 停止标记、Case 状态与未释放 unknown 占位
  if (typeof isStopping === 'function' && isStopping(run.id)) {
    return {
      ok: false,
      code: 'stopped_during_handover',
      reason: '交棒准备期间父运行收到停止指令，已中止交棒。',
    };
  }
  const latestCase = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
  if (!latestCase || latestCase.state !== 'running' || latestCase.segment !== run.segment) {
    return {
      ok: false,
      code: 'stale_control',
      reason: '交棒准备期间委托状态或段号已变化，已取消交棒。',
    };
  }
  if (Array.isArray(latestCase.unresolvedRunIds) && latestCase.unresolvedRunIds.length > 0) {
    return {
      ok: false,
      code: 'unresolved_runs',
      reason: '交棒准备期间出现未释放的 unknown 运行占位，已取消交棒；请先执行 release。',
    };
  }

  const originTurnContext = resolveOriginTurnContext(latestCase, run, triggerPost);
  const handoverTurnContext = inheritTurnContext(originTurnContext, {
    via: 'handover',
    originRunId: run.id,
  });
  let salonMeta = {};
  if (originTurnContext.stage === 'salon_turn') {
    salonMeta = readSalonCarryMeta(run, triggerPost);
    const salonPlan = compileCasePlan(latestCase, { strict: false });
    if (salonPlan.kind === 'salon') {
      const targetSeatIdx = salonPlan.participants.findIndex((m) => m.id === targetId);
      if (targetSeatIdx >= 0) {
        // 交棒给正式参与席时按目标席位重算 seatIndex，避免重复发言
        salonMeta.seatIndex = targetSeatIdx;
      } else if (salonMeta.seatIndex === undefined) {
        // 交棒给侧翼 advisor 时保留原席位游标，避免错位跳回 0 席
        const originSeatIdx = salonPlan.participants.findIndex((m) => m.id === run.memberId);
        if (originSeatIdx >= 0) salonMeta.seatIndex = originSeatIdx;
      }
    }
  }

  const handoverInput = {
    phase: 'handover',
    turnContext: handoverTurnContext,
    ...(run.input?.gatherPostId ? { gatherPostId: run.input.gatherPostId } : {}),
    ...(run.input?.deliveryPostId ? { deliveryPostId: run.input.deliveryPostId } : {}),
    nextStep: action.nextStep,
    refs: action.refs ?? [],
    peerDepth: (evaluation.currentDepth ?? 0) + 1,
    fromMember: run.memberId,
    ...salonMeta,
  };
  const handoverPreKeys = typeof dispatcher?.resolvePreStartExclusiveKeys === 'function'
    ? dispatcher.resolvePreStartExclusiveKeys({
        caseRecord: latestCase,
        member: effectiveTargetMember,
        run: { input: handoverInput, access: targetAccess, purpose: targetPurpose, adapter },
        adapter,
        workspaceInfo,
      })
    : null;

  let reserved;
  try {
    reserved = store.reserveRuns({
      caseId: latestCase.id,
      segment: run.segment,
      expectedCaseState: 'running',
      expectedSegment: run.segment,
      triggerPost: {
        kind: 'handover',
        fromMember: run.memberId,
        toMembers: [targetId],
        refPostId: run.triggerPostId,
        sourceRunId: run.id,
        inputPostIdField: 'handoverPostId',
        payload: {
          nextStep: action.nextStep,
          refs: action.refs ?? [],
          peerDepth: (evaluation.currentDepth ?? 0) + 1,
          fromMember: run.memberId,
          turnContext: handoverTurnContext,
          ...salonMeta,
        },
      },
      runs: [{
        memberId: targetId,
        purpose: targetPurpose,
        access: targetAccess,
        adapter,
        workspaceId: targetAccess === 'write' ? (workspaceInfo?.workspaceId ?? null) : null,
        ...(handoverPreKeys
          ? {
              sessionKey: handoverPreKeys.sessionKey,
              memoryKey: handoverPreKeys.memoryKey,
              ...(handoverPreKeys.binding ? { binding: handoverPreKeys.binding } : {}),
            }
          : {}),
        executionSnapshot,
        input: handoverInput,
      }],
      instanceId,
    });
  } catch (err) {
    return {
      ok: false,
      code: err?.details?.reason || err?.code || 'reserve_failed',
      reason: err?.message || '预留 handover 目标运行失败。',
    };
  }

  return {
    ok: true,
    handoverPost: reserved.triggerPost,
    runs: reserved.runs,
    workspaceInfo,
  };
}

const PEER_INLINE_HELPERS = {
  isBlindReviewPairBlocked,
  checkInlinePeerStaticGate,
  checkInlinePeerDriverCaps,
  isMemberBusyInCase,
  findCaseMember,
  resolveRunPeerDepth,
  computeReviewBudgetFloor,
  resolveOriginTurnContext,
};

/**
 * 组合导出轮内单工具 ask_peer 协调器（实际协调实现位于 ./peer-inline.mjs）。
 */
export function createPeerAskCoordinator(opts = {}) {
  return createInlinePeerAskCoordinator({
    ...opts,
    defaultTimeoutMs: opts.defaultTimeoutMs ?? DEFAULT_INLINE_PEER_TIMEOUT_MS,
    helpers: PEER_INLINE_HELPERS,
  });
}
