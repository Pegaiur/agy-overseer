// Worker 直连编排模块（Sidecar 层）：回合末 ovsr-action（ask_peer / handover / ask_human / complete）与可选轮内单工具 peer-ask 协调器。
import crypto from 'node:crypto';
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
import { safeEqualUtf8 } from '../platform/fs-security.mjs';

const DEFAULT_INLINE_PEER_TIMEOUT_MS = 90_000;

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
      await dispatcher.checkDriverForMember({
        member: effectiveTargetMember,
        request: {
          supportsWorktree:
            targetAccess === 'write' && caseRecord.config?.workspace?.mode === 'worktree',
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

const INLINE_REPLY_MAX_BYTES = 65536;

function extractInlineReplyPayload(settledRun, replyPost, store = null) {
  const reportPath = replyPost?.payload?.reportPath ?? settledRun?.result?.reportPath ?? null;
  const postId = replyPost?.id ?? null;

  if (typeof replyPost?.payload?.text === 'string' && replyPost.payload.text.trim()) {
    return { text: replyPost.payload.text.trim(), truncated: false };
  }
  // R1 & N4：按协议最大切片（65536 B）读取授权 reportPath；若读取失败记录诊断并显式披露错误
  let artifactReadError = null;
  if (store && settledRun?.id) {
    try {
      const art = store.readArtifact({
        runId: settledRun.id,
        kind: 'report',
        offset: 0,
        limit: INLINE_REPLY_MAX_BYTES,
        viewer: 'internal_gather',
      });
      if (typeof art?.content === 'string' && art.content.trim()) {
        if (art.hasMore === true) {
          return {
            text: art.content,
            truncated: true,
            totalBytes: art.totalBytes ?? null,
            nextOffset: art.nextOffset ?? null,
            reportPath,
            postId,
          };
        }
        return { text: art.content.trim(), truncated: false };
      }
    } catch (err) {
      artifactReadError = err?.details?.reason || err?.code || err?.message || 'artifact_read_failed';
      process.stderr.write(
        `[peer] warn stage=extract_inline_reply runId=${String(settledRun.id)} err=${String(artifactReadError)}\n`,
      );
    }
  }
  if (typeof replyPost?.payload?.preview === 'string' && replyPost.payload.preview.trim()) {
    return {
      text: replyPost.payload.preview.trim(),
      truncated: Boolean(reportPath),
      ...(artifactReadError ? { artifactReadError } : {}),
      ...(reportPath
        ? {
            totalBytes: settledRun?.result?.reportBytes ?? null,
            nextOffset: 0,
            reportPath,
            postId,
          }
        : {}),
    };
  }
  if (typeof settledRun?.result?.preview === 'string' && settledRun.result.preview.trim()) {
    return {
      text: settledRun.result.preview.trim(),
      truncated: Boolean(reportPath),
      ...(artifactReadError ? { artifactReadError } : {}),
      ...(reportPath
        ? {
            totalBytes: settledRun?.result?.reportBytes ?? null,
            nextOffset: 0,
            reportPath,
            postId,
          }
        : {}),
    };
  }
  return {
    text: '',
    truncated: false,
    ...(artifactReadError ? { artifactReadError } : {}),
  };
}

/**
 * 可选轮内单工具 ask_peer 协调器：
 * - 独立临时 peerToken（timingSafeEqual 核验）；
 * - 严禁进入父 Run 串行 runQueues：短事务登记 ask 帖与子 Run 后脱离父队列 Promise 竞速等待；
 * - 父 stop 立即中止等待并级联中断子 Run；超时迟答仅归档 reply 不推进委托。
 */
export function createPeerAskCoordinator({
  store,
  dispatcher,
  getInstanceId,
  isDraining = () => false,
  isParentStopping = () => false,
  launchPeerRun,
  stopPeerRun,
  clock = () => Date.now(),
  defaultTimeoutMs = DEFAULT_INLINE_PEER_TIMEOUT_MS,
  getParentDeadlineAt = () => null,
}) {
  const tokenByRunId = new Map(); // runId -> token
  const inlineSeqByRunId = new Map(); // runId -> seq
  const waitersByChildRunId = new Map(); // childRunId -> waiter
  const waitersByParentRunId = new Map(); // parentRunId -> Set<waiter>
  const pendingAskTasks = new Set();

  function issueToken(runId) {
    // 使用 hex 编码避免 base64url 以 `--` 开头时被 CLI 参数解析器误识别为选项标志
    const token = crypto.randomBytes(24).toString('hex');
    tokenByRunId.set(runId, token);
    return token;
  }

  function revokeToken(runId) {
    tokenByRunId.delete(runId);
    inlineSeqByRunId.delete(runId);
  }

  function verifyToken(runId, presentedToken) {
    if (typeof runId !== 'string' || typeof presentedToken !== 'string') return false;
    const expected = tokenByRunId.get(runId);
    if (!expected) return false;
    return safeEqualUtf8(expected, presentedToken);
  }

  function removeWaiter(waiter) {
    waitersByChildRunId.delete(waiter.childRunId);
    const set = waitersByParentRunId.get(waiter.parentRunId);
    if (set) {
      set.delete(waiter);
      if (set.size === 0) waitersByParentRunId.delete(waiter.parentRunId);
    }
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
  }

  function notifyPeerChildSettled(childRunId, settledRun, replyPost = null) {
    const waiter = waitersByChildRunId.get(childRunId);
    if (!waiter || waiter.settled) {
      // 超时或父任务停止后的迟答：reply 已由 settlement 归档，不再推进父任务
      return { handled: false, archivedLate: true };
    }
    waiter.settled = true;
    removeWaiter(waiter);

    if (settledRun.status === 'completed') {
      const extracted = extractInlineReplyPayload(settledRun, replyPost, store);
      waiter.resolve({
        ok: true,
        askPostId: waiter.askPostId,
        childRunId,
        replyPostId: replyPost?.id ?? null,
        from: waiter.toMemberId,
        status: settledRun.status,
        reply: extracted.text,
        ...(extracted.artifactReadError ? { artifactReadError: extracted.artifactReadError } : {}),
        ...(extracted.truncated
          ? {
              truncated: true,
              totalBytes: extracted.totalBytes ?? null,
              nextOffset: extracted.nextOffset ?? null,
              reportPath: extracted.reportPath ?? null,
              postId: extracted.postId ?? replyPost?.id ?? null,
            }
          : {}),
      });
    } else {
      waiter.resolve({
        ok: false,
        askPostId: waiter.askPostId,
        childRunId,
        from: waiter.toMemberId,
        status: settledRun.status,
        error: {
          code: settledRun.status === 'cancelled' ? 'PEER_CANCELLED' : 'PEER_FAILED',
          reason: settledRun.reason || settledRun.status,
          message: `同伴成员 ${waiter.toMemberId} 答疑未完成（status=${settledRun.status}${settledRun.reason ? `, reason=${settledRun.reason}` : ''}）。`,
        },
      });
    }
    return { handled: true, archivedLate: false };
  }

  function cancelParentWaiters(parentRunId, reason = 'parent_stopped', { cascade = true } = {}) {
    const set = waitersByParentRunId.get(parentRunId);
    if (!set || set.size === 0) return [];
    const list = Array.from(set);
    const cascadedChildIds = [];
    for (const waiter of list) {
      if (waiter.settled) continue;
      waiter.settled = true;
      removeWaiter(waiter);
      cascadedChildIds.push(waiter.childRunId);
      waiter.resolve({
        ok: false,
        askPostId: waiter.askPostId,
        childRunId: waiter.childRunId,
        from: waiter.toMemberId,
        error: {
          code: 'PARENT_STOPPED',
          reason,
          message: `父运行 ${parentRunId} 已停止，已中止轮内等待并级联中断子运行 ${waiter.childRunId}。`,
        },
      });
      if (cascade && typeof stopPeerRun === 'function') {
        try {
          Promise.resolve(stopPeerRun({ runId: waiter.childRunId, reason: 'parent_stopped' })).catch(() => {});
        } catch {}
      }
    }
    return cascadedChildIds;
  }

  function cancelAllWaiters(reason = 'engine_disposing') {
    const parentIds = Array.from(waitersByParentRunId.keys());
    const cascaded = [];
    for (const parentId of parentIds) {
      cascaded.push(...cancelParentWaiters(parentId, reason));
    }
    return cascaded;
  }

  function hasPendingWaiters() {
    return waitersByChildRunId.size > 0 || pendingAskTasks.size > 0;
  }

  function getPendingTasks() {
    return Array.from(pendingAskTasks);
  }

  async function handlePeerAsk(rawPayload) {
    const task = (async () => {
      const payload = isPlainObject(rawPayload) ? rawPayload : {};
      const activeInstanceId = getInstanceId();

      if (payload.instanceId !== activeInstanceId) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'instance_mismatch',
            message: '轮内 ask_peer 实例代次不匹配，已拒绝。',
          },
        };
      }
      if (isDraining()) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.BUSY,
            reason: 'draining',
            message: 'Sidecar 正在排空重载，暂不接收新的轮内 ask_peer。',
          },
        };
      }

      const parentRunId = typeof payload.runId === 'string' ? payload.runId.trim() : '';
      const peerToken = typeof payload.peerToken === 'string' ? payload.peerToken : '';
      if (parentRunId && isParentStopping(parentRunId)) {
        return {
          ok: false,
          error: {
            code: 'PARENT_STOPPED',
            reason: 'parent_stopping',
            message: `父运行 ${parentRunId} 正在停止，不再受理新的轮内 ask_peer。`,
          },
        };
      }
      if (!parentRunId || !verifyToken(parentRunId, peerToken)) {
        return {
          ok: false,
          error: {
            code: 'UNAUTHORIZED_PEER_TOKEN',
            reason: 'invalid_peer_token',
            message: '轮内 ask_peer 临时令牌无效或已过期。',
          },
        };
      }

      const toMemberId = typeof payload.to === 'string' ? payload.to.trim() : '';
      const question = typeof payload.question === 'string' ? payload.question.trim() : '';
      const refs = Array.isArray(payload.refs)
        ? payload.refs.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
        : [];
      if (!toMemberId || !question) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.INVALID_INPUT,
            reason: 'invalid_input',
            message: 'ask_peer 必须提供非空 to 与 question。',
          },
        };
      }

      const parentRun = store.getRun(parentRunId, { viewer: 'internal_gather' });
      if (!parentRun) {
        return {
          ok: false,
          error: { code: ERROR_CODES.NOT_FOUND, reason: 'parent_run_not_found', message: '父运行不存在。' },
        };
      }
      if (parentRun.instanceId !== activeInstanceId) {
        return {
          ok: false,
          error: { code: ERROR_CODES.STALE_CONTROL, reason: 'instance_mismatch', message: '父运行所属实例已过期。' },
        };
      }
      if (parentRun.status !== 'starting' && parentRun.status !== 'running') {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'parent_not_active',
            message: `父运行当前状态为 ${parentRun.status}，不再受理轮内 ask_peer。`,
          },
        };
      }

      const caseRecord = store.getCase(parentRun.caseId, { viewer: 'internal_gather' });
      if (!caseRecord || caseRecord.state !== 'running' || caseRecord.segment !== parentRun.segment) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'case_not_running',
            message: '所属委托已暂停、切段或关闭，不再受理轮内 ask_peer。',
          },
        };
      }
      if (Array.isArray(caseRecord.unresolvedRunIds) && caseRecord.unresolvedRunIds.length > 0) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'unresolved_runs',
            unresolvedRunIds: [...caseRecord.unresolvedRunIds],
            message: '存在未释放的 unknown 运行占位，拒绝轮内 ask_peer；请先执行 release。',
          },
        };
      }

      const parentMember = findCaseMember(caseRecord, parentRun.memberId);
      if (!parentMember) {
        return {
          ok: false,
          error: { code: 'member_not_found', reason: 'member_not_found', message: '父运行成员不在名册中。' },
        };
      }

      // 先校验静态门禁，避免无谓异步探测并保留既有错误码顺序
      const inlineStaticGate = checkInlinePeerStaticGate({
        caseRecord,
        member: parentMember,
        workerPreset: dispatcher.getWorkerPreset(parentMember),
        blindReviewActive: false,
      });
      if (!inlineStaticGate.enabled) {
        return {
          ok: false,
          error: {
            code: 'INLINE_PEER_UNSUPPORTED',
            reason: inlineStaticGate.reason,
            message: inlineStaticGate.reason === 'member_inline_peer_disabled'
              ? '当前成员已显式禁用轮内 ask_peer（inlinePeer=false）。'
              : '当前委托或 Worker 预设未开启轮内 ask_peer（需 peerMode=inline 且预设 inlinePeer=true）。',
          },
        };
      }

      // 探测父驱动能力（显式传播真实错误，不再吞错误报 driver_not_interruptible）
      let parentCapCheck;
      try {
        parentCapCheck = await dispatcher.checkDriverForMember({
          member: parentMember,
          request: {},
        });
      } catch (err) {
        return {
          ok: false,
          error: {
            code: err instanceof ContractError ? err.code : ERROR_CODES.UNSUPPORTED,
            reason: err?.details?.reason || 'driver_unavailable',
            message: err?.message || `父成员 ${parentMember.id} 驱动不可用。`,
          },
        };
      }
      const inlineCapsGate = checkInlinePeerDriverCaps(parentCapCheck?.effective ?? null);
      if (!inlineCapsGate.enabled) {
        return {
          ok: false,
          error: {
            code: 'INLINE_PEER_UNSUPPORTED',
            reason: inlineCapsGate.reason,
            message: inlineCapsGate.reason === 'driver_not_interruptible'
              ? '当前驱动不支持可靠程序中断，已拒绝轮内 ask_peer 通道；请回退至回合末 ovsr-action。'
              : '当前驱动不支持轮内 ask_peer 通道；请回退至回合末 ovsr-action。',
          },
        };
      }

      const parentTrigger = store.posts.getPostById(parentRun.triggerPostId, { viewer: 'internal_gather' });
      const parentDepth = resolveRunPeerDepth(parentTrigger, parentRun);
      const depthCheck = checkPeerActionDepth('ask_peer', parentDepth, PEER_MAX_DEPTH);
      if (!depthCheck.allowed) {
        return {
          ok: false,
          error: { code: depthCheck.code, reason: depthCheck.code, message: depthCheck.reason },
        };
      }

      const blindBlocked = isBlindReviewPairBlocked({ caseRecord, posts: null });
      const auth = canAsk(caseRecord.members, parentRun.memberId, [toMemberId], {
        independentReviewActive: blindBlocked,
      });
      if (!auth.allowed) {
        const denied = auth.denied[0];
        return {
          ok: false,
          error: {
            code: denied?.code || 'peer_not_authorized',
            reason: denied?.code || 'peer_not_authorized',
            message: denied?.reason || '目标未获授权。',
          },
        };
      }

      const busyRun = isMemberBusyInCase(caseRecord, toMemberId);
      if (busyRun) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.BUSY,
            reason: 'target_busy',
            conflictingRunId: busyRun.id,
            message: `目标成员 ${toMemberId} 当前正在执行（${busyRun.id}），拒绝排队或自动换人。`,
          },
        };
      }

      const targetMember = findCaseMember(caseRecord, toMemberId);
      if (!targetMember) {
        return {
          ok: false,
          error: { code: 'member_not_found', reason: 'member_not_found', message: `目标成员不存在：${toMemberId}` },
        };
      }

      let targetCap;
      try {
        targetCap = await dispatcher.checkDriverForMember({ member: targetMember, request: {} });
      } catch (err) {
        return {
          ok: false,
          error: {
            code: err instanceof ContractError ? err.code : ERROR_CODES.UNSUPPORTED,
            reason: err?.details?.reason || 'driver_unavailable',
            message: err?.message || `目标成员 ${toMemberId} 驱动不可用。`,
          },
        };
      }

      // 异步探测后再次同步核验父 Run（含同步停止冻结标记）与委托状态及预算，避免竞态穿透
      if (isParentStopping(parentRunId)) {
        return {
          ok: false,
          error: {
            code: 'PARENT_STOPPED',
            reason: 'parent_stopping',
            message: `父运行 ${parentRunId} 正在停止，取消轮内 ask_peer。`,
          },
        };
      }
      const freshParent = store.getRun(parentRunId, { viewer: 'internal_gather' });
      const freshCase = store.getCase(parentRun.caseId, { viewer: 'internal_gather' });
      if (
        !freshParent ||
        (freshParent.status !== 'starting' && freshParent.status !== 'running') ||
        !freshCase ||
        freshCase.state !== 'running' ||
        freshCase.segment !== parentRun.segment
      ) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'parent_not_active',
            message: '父运行或所属委托状态已变更，取消轮内 ask_peer。',
          },
        };
      }
      if (Array.isArray(freshCase.unresolvedRunIds) && freshCase.unresolvedRunIds.length > 0) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'unresolved_runs',
            unresolvedRunIds: [...freshCase.unresolvedRunIds],
            message: '存在未释放的 unknown 运行占位，取消轮内 ask_peer；请先执行 release。',
          },
        };
      }
      const freshBusy = isMemberBusyInCase(freshCase, toMemberId);
      if (freshBusy) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.BUSY,
            reason: 'target_busy',
            conflictingRunId: freshBusy.id,
            message: `目标成员 ${toMemberId} 当前正在执行（${freshBusy.id}），拒绝排队或自动换人。`,
          },
        };
      }
      const reviewerFloor = computeReviewBudgetFloor(freshCase, freshParent);
      if (reviewerFloor > 0 && freshCase.remainingRuns < 1 + reviewerFloor) {
        return {
          ok: false,
          error: {
            code: 'BUDGET_EXHAUSTED',
            reason: 'budget_exhausted',
            reservedForReview: reviewerFloor,
            remainingRuns: freshCase.remainingRuns,
            message: `轮内 ask_peer 需预留 1 次且须保留 ${reviewerFloor} 次复审底线（共需 ${1 + reviewerFloor}，当前剩余 ${freshCase.remainingRuns}）。`,
          },
        };
      }
      // 轮内 ask 帖设 sourceRunId = null（记录 payload.parentRunId），单事务原子落账；成功后才推进内存 inlineSeq
      const parentTurnContext = resolveOriginTurnContext(freshCase, freshParent, parentTrigger);
      const inlineReplyTurnContext = inheritTurnContext(parentTurnContext, {
        via: 'ask_reply',
        originRunId: freshParent.id,
      });
      const inlineSeq = (inlineSeqByRunId.get(parentRunId) || 0) + 1;
      const adapter = targetCap.driverId;
      const inlineAskInput = {
        phase: 'ask_reply',
        turnContext: inlineReplyTurnContext,
        inline: true,
        parentRunId: freshParent.id,
        question,
        refs,
        peerDepth: parentDepth + 1,
        fromMember: freshParent.memberId,
      };
      const inlinePreKeys = typeof dispatcher?.resolvePreStartExclusiveKeys === 'function'
        ? dispatcher.resolvePreStartExclusiveKeys({
            caseRecord: freshCase,
            member: { ...targetMember, access: 'read', purpose: targetMember.purpose === 'review' ? 'review' : 'research' },
            run: { input: inlineAskInput, access: 'read', adapter },
            adapter,
          })
        : null;
      let reserved;
      try {
        reserved = store.reserveRuns({
          caseId: freshCase.id,
          segment: freshCase.segment,
          expectedCaseState: 'running',
          expectedSegment: parentRun.segment,
          triggerPost: {
            kind: 'ask',
            fromMember: freshParent.memberId,
            toMembers: [toMemberId],
            refPostId: freshParent.triggerPostId,
            sourceRunId: null,
            inputPostIdField: 'askPostId',
            payload: {
              inline: true,
              inlineSeq,
              parentRunId: freshParent.id,
              turnContext: parentTurnContext,
              question,
              refs,
              peerDepth: parentDepth + 1,
            },
          },
          runs: [{
            memberId: toMemberId,
            purpose: targetMember.purpose === 'review' ? 'review' : 'research',
            access: 'read',
            adapter,
            ...(inlinePreKeys ? { sessionKey: inlinePreKeys.sessionKey, memoryKey: inlinePreKeys.memoryKey } : {}),
            executionSnapshot: dispatcher.buildSnapshotForMember(targetMember, adapter),
            input: inlineAskInput,
          }],
          instanceId: activeInstanceId,
        });
      } catch (err) {
        const isBudget = err?.details?.reason === 'budget_exhausted';
        return {
          ok: false,
          error: {
            code: isBudget ? 'BUDGET_EXHAUSTED' : (err?.code || 'RESERVE_FAILED'),
            reason: err?.details?.reason || err?.code || 'reserve_failed',
            ...(err?.details?.remainingRuns !== undefined ? { remainingRuns: err.details.remainingRuns } : {}),
            message: err?.message || '预留轮内答疑子运行失败。',
          },
        };
      }
      inlineSeqByRunId.set(parentRunId, inlineSeq);
      const askPost = reserved.triggerPost;

      const childRun = reserved.runs[0];
      const requestedTimeout = Number.isSafeInteger(payload.timeoutMs) && payload.timeoutMs > 0
        ? Math.min(payload.timeoutMs, defaultTimeoutMs)
        : defaultTimeoutMs;
      const parentDeadlineAt = getParentDeadlineAt(parentRunId);
      const remainingParentMs = Number.isFinite(parentDeadlineAt)
        ? Math.max(0, parentDeadlineAt - clock())
        : requestedTimeout;
      const effectiveTimeoutMs = Math.min(requestedTimeout, remainingParentMs);

      if (effectiveTimeoutMs <= 0) {
        store.settleRun({
          runId: childRun.id,
          instanceId: activeInstanceId,
          status: 'cancelled',
          reason: 'parent_deadline_exhausted',
          refundBudget: true,
        });
        return {
          ok: false,
          error: {
            code: 'PEER_TIMEOUT',
            reason: 'parent_deadline_exhausted',
            askPostId: askPost.id,
            childRunId: childRun.id,
            message: '父运行剩余时限不足，取消轮内 ask_peer。',
          },
        };
      }

      let resolveWaiter;
      const waiterPromise = new Promise((resolve) => { resolveWaiter = resolve; });
      const waiter = {
        parentRunId,
        childRunId: childRun.id,
        askPostId: askPost.id,
        toMemberId,
        settled: false,
        timer: null,
        resolve: resolveWaiter,
      };
      waitersByChildRunId.set(childRun.id, waiter);
      let pSet = waitersByParentRunId.get(parentRunId);
      if (!pSet) {
        pSet = new Set();
        waitersByParentRunId.set(parentRunId, pSet);
      }
      pSet.add(waiter);

      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeWaiter(waiter);
        waiter.resolve({
          ok: false,
          askPostId: askPost.id,
          childRunId: childRun.id,
          from: toMemberId,
          error: {
            code: 'PEER_TIMEOUT',
            reason: 'timeout',
            message: `轮内 ask_peer 等待 ${toMemberId} 答复超时（${effectiveTimeoutMs}ms）；迟答将仅归档不推进父任务。`,
          },
        });
      }, effectiveTimeoutMs);
      waiter.timer.unref?.();

      function settleFailedChildOnLaunchError(err) {
        let settlementError = null;
        try {
          const cur = store.getRun(childRun.id, { viewer: 'internal_gather' });
          if (cur && cur.status === 'starting') {
            store.settleRun({
              runId: childRun.id,
              instanceId: activeInstanceId,
              status: 'failed',
              reason: 'launch_failed',
              activityText: `启动轮内答疑子运行失败：${String(err?.message || 'launch_failed').slice(0, 160)}`,
              refundBudget: cur.sendState === 'none',
            });
          }
        } catch (settleErr) {
          if (!(settleErr instanceof ContractError && settleErr.code === ERROR_CODES.STALE_CONTROL)) {
            settlementError = settleErr;
            process.stderr.write(
              `[peer] error stage=settle_failed_child runId=${String(childRun.id)} err=${String(settleErr?.message || settleErr)}\n`,
            );
          }
        }
        return {
          ok: false,
          askPostId: askPost.id,
          childRunId: childRun.id,
          from: toMemberId,
          error: {
            code: settlementError ? 'LAUNCH_FAILED_UNSETTLED' : 'LAUNCH_FAILED',
            reason: err?.code || 'launch_failed',
            message: settlementError
              ? `${err?.message || '启动轮内答疑子运行失败。'}（子运行失败结算异常，请核查占用：${settlementError?.message || String(settlementError)}）`
              : (err?.message || '启动轮内答疑子运行失败。'),
            ...(settlementError
              ? {
                  childSettlementFailed: true,
                  childSettlementError: settlementError?.code || settlementError?.message || 'settlement_failed',
                }
              : {}),
          },
        };
      }

      // 脱离父 Run 串行 runQueues 异步启动子 Run
      try {
        Promise.resolve(
          launchPeerRun({
            caseRecord: freshCase,
            run: childRun,
            member: targetMember,
            triggerPost: askPost,
          }),
        ).catch((err) => {
          const failureResult = settleFailedChildOnLaunchError(err);
          if (!waiter.settled) {
            waiter.settled = true;
            removeWaiter(waiter);
            waiter.resolve(failureResult);
          }
        });
      } catch (err) {
        const failureResult = settleFailedChildOnLaunchError(err);
        waiter.settled = true;
        removeWaiter(waiter);
        return failureResult;
      }

      return waiterPromise;
    })();

    pendingAskTasks.add(task);
    task.finally(() => {
      pendingAskTasks.delete(task);
    });
    return task;
  }

  return {
    issueToken,
    revokeToken,
    verifyToken,
    notifyPeerChildSettled,
    cancelParentWaiters,
    cancelAllWaiters,
    hasPendingWaiters,
    getPendingTasks,
    handlePeerAsk,
  };
}
