// Case 统一状态推进器（Sidecar 层）：
// 接入 CasePlan / TurnContext / ExitFact / evaluateReviewGather / salon unanimous 与单事务 planAdvance。
// 严格保持单向分层：零 store/adapters/mcp/ui 导入，零 I/O，所有异步启动均在事务提交后执行。
import { ContractError, ERROR_CODES, extractTextPreview } from '../shared/contract.mjs';
import { isActiveRunStatus, isPlainObject } from '../shared/primitives.mjs';
import {
  compileCasePlan,
  createExitFact,
  evaluateReviewGather,
  inheritTurnContext,
  normalizeTurnContext,
} from '../shared/protocol.mjs';
import {
  findCaseMember,
  planEndTurnAskPeerDirective,
  reserveEndTurnHandover,
  resolveOriginTurnContext,
} from './peer.mjs';

function canSingleAutoCloseOnComplete(actionEval) {
  if (!actionEval) return true;
  return actionEval.ok === true && actionEval.action?.action === 'complete';
}

function isNewProtocolCase(caseRecord) {
  return Number(caseRecord?.config?.protocolVersion ?? 0) >= 1;
}

function sanitizeToken(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return fallback;
  return trimmed;
}

/**
 * 按逻辑返工周期统计已使用返工次数（ask_return 与 handover 严格继承 cycle，绝不重复扣减 maxReworks）。
 */
function countReworksUsed(caseRecord) {
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  const cycles = new Set();
  let legacyCount = 0;
  for (const r of runs) {
    const tc = r?.input?.turnContext;
    if (tc?.stage === 'rework') {
      if (Number.isSafeInteger(tc.cycle) && tc.cycle >= 1) {
        cycles.add(tc.cycle);
      } else {
        legacyCount += 1;
      }
    } else if (!tc && r?.input?.phase === 'rework') {
      legacyCount += 1;
    }
  }
  return cycles.size + legacyCount;
}

function maxExistingReworkCycle(caseRecord) {
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  let maxCycle = 0;
  let legacyCount = 0;
  for (const r of runs) {
    const tc = r?.input?.turnContext;
    if (tc?.stage === 'rework') {
      if (Number.isSafeInteger(tc.cycle) && tc.cycle >= 1) {
        if (tc.cycle > maxCycle) maxCycle = tc.cycle;
      } else {
        legacyCount += 1;
      }
    } else if (!tc && r?.input?.phase === 'rework') {
      legacyCount += 1;
    }
  }
  return Math.max(maxCycle, legacyCount);
}

function compilePlan(caseRecord) {
  return compileCasePlan(caseRecord, { strict: false });
}

function isWritableMember(member) {
  return Boolean(
    member && (member.access === 'write' || (member.access !== 'read' && member.purpose === 'implement')),
  );
}

/**
 * 为返工选取责任写者：
 * - review_loop 优先由最后实际交付者（deliveryPost.fromMember，须在 plan.producers 中）承担，否则回落 plan.lead；
 * - consult / salon / single 仅选取明确具备写职责的成员，绝不将只读成员升格为写者。
 */
function resolveReworkProducer(caseRecord, plan, deliveryPost = null) {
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

function isCaseWorktreeReusable(caseRecord) {
  const mode = caseRecord?.config?.workspace?.mode || 'direct';
  const workspaces = Array.isArray(caseRecord?.workspaces) ? caseRecord.workspaces : [];
  if (mode === 'direct') {
    return !workspaces.some((ws) => ws && ws.writerRunId !== null);
  }
  const ownedWt = workspaces.find((ws) => ws && ws.kind === 'worktree' && ws.ownerCaseId === caseRecord.id);
  return Boolean(ownedWt && ownedWt.writerRunId === null);
}

function findOwnedWorktree(caseRecord) {
  return (caseRecord?.workspaces || []).find(
    (ws) => ws && ws.kind === 'worktree' && ws.ownerCaseId === caseRecord.id,
  ) ?? null;
}

function buildGatherRepliesSnapshot(replyPosts) {
  // R1：齐卷 broadcast 仅引用 replyPostIds 与精简元数据/有界摘要，绝不再次复制整份答卷原文
  return replyPosts.map((p) => {
    const payload = isPlainObject(p?.payload) ? p.payload : {};
    const rawPreview =
      (typeof payload.preview === 'string' && payload.preview.trim()) ||
      (typeof payload.reportPreview === 'string' && payload.reportPreview.trim()) ||
      '';
    const preview = rawPreview ? extractTextPreview(rawPreview, 400) : null;
    return {
      id: p.id,
      postId: p.id,
      fromMember: p.fromMember ?? null,
      sourceRunId: p.sourceRunId ?? null,
      payload: {
        runId: payload.runId ?? p.sourceRunId ?? null,
        ...(payload.phase !== undefined ? { phase: payload.phase } : {}),
        ...(payload.turnContext ? { turnContext: payload.turnContext } : {}),
        ...(preview ? { preview } : {}),
        ...(typeof payload.reportPath === 'string' && payload.reportPath.trim() ? { reportPath: payload.reportPath } : {}),
        ...(typeof payload.artifactDir === 'string' && payload.artifactDir.trim() ? { artifactDir: payload.artifactDir } : {}),
        ...(payload.verdict !== undefined ? { verdict: payload.verdict } : {}),
        ...(typeof payload.needsRework === 'boolean' ? { needsRework: payload.needsRework } : {}),
        ...(payload.action ? { action: payload.action } : {}),
        ...(payload.actionError ? { actionError: payload.actionError } : {}),
      },
    };
  });
}

function resolveActionErrorReason(actionErr) {
  if (!actionErr) return 'action_rejected';
  if (actionErr.code === 'action_parse_incomplete' || actionErr.code === 'duplicate_action') {
    return actionErr.code;
  }
  return actionErr.malformed ? 'invalid_action' : (actionErr.code || 'action_rejected');
}

function mapGatherActionErrorReason(code) {
  return code === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action';
}

function collectAskHumanRefs(replies) {
  const questionPostIds = [];
  const askerMemberIds = [];
  let hasAskHuman = false;
  for (const r of replies) {
    if (r?.payload?.action?.action === 'ask_human') {
      hasAskHuman = true;
      if (Number.isSafeInteger(r.id) && r.id >= 1) questionPostIds.push(r.id);
      if (typeof r.fromMember === 'string' && r.fromMember.trim()) askerMemberIds.push(r.fromMember.trim());
    }
  }
  return { hasAskHuman, questionPostIds, askerMemberIds };
}

function buildAnchor({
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

function makeWaitDirective(exitClass, reason, anchor, extra = {}) {
  const safeReason = sanitizeToken(reason, 'waiting');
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

function isValidDeliveryPost(post) {
  return Boolean(post && post.kind === 'delivery' && post.payload?.isValidDelivery !== false);
}

function getUnresolvedRunIds(caseRecord) {
  return Array.isArray(caseRecord?.unresolvedRunIds) ? caseRecord.unresolvedRunIds : [];
}

function isValidGatherBroadcastForDelivery(gatherPost, caseId, { currentV = null, planDeliveryPostId = null, getPostById = null } = {}) {
  if (!gatherPost || gatherPost.caseId !== caseId || gatherPost.kind !== 'broadcast') {
    return false;
  }
  if (gatherPost.payload?.kind === 'ask_gather') {
    return false;
  }
  const hasCurrentV = Number.isSafeInteger(currentV) && currentV >= 1;
  if (!hasCurrentV) {
    return false;
  }
  const hasPlanDeliv = Number.isSafeInteger(planDeliveryPostId) && planDeliveryPostId >= 1;
  if (hasPlanDeliv && planDeliveryPostId !== currentV) {
    return false;
  }
  if (gatherPost.payload?.deliveryPostId !== currentV) {
    return false;
  }
  if (typeof getPostById === 'function') {
    const solicitId = gatherPost.refPostId ?? gatherPost.payload?.solicitPostId ?? null;
    if (!Number.isSafeInteger(solicitId) || solicitId < 1) {
      return false;
    }
    const solicitPost = getPostById(solicitId);
    if (
      !solicitPost ||
      solicitPost.caseId !== caseId ||
      solicitPost.kind !== 'solicit' ||
      solicitPost.payload?.phase !== 'review' ||
      solicitPost.payload?.deliveryPostId !== currentV
    ) {
      return false;
    }
  }
  return true;
}

function resolveConsultFinalReplyForMember({ caseRecord, initialReply, store, runs }) {
  let currentPost = initialReply;
  const visitedPostIds = new Set();
  const visitedRunIds = new Set();
  while (currentPost) {
    if (currentPost.id !== undefined && currentPost.id !== null) {
      if (visitedPostIds.has(currentPost.id)) return { status: 'missing' };
      visitedPostIds.add(currentPost.id);
    }
    if (currentPost?.payload?.actionError) {
      return { status: 'reply', post: currentPost };
    }
    const actionKind = currentPost?.payload?.action?.action ?? null;
    if (actionKind !== 'ask_peer' && actionKind !== 'handover') {
      return { status: 'reply', post: currentPost };
    }
    const srcRunId = currentPost?.sourceRunId ?? null;
    if (!srcRunId || visitedRunIds.has(srcRunId)) {
      return { status: 'missing' };
    }
    visitedRunIds.add(srcRunId);

    if (actionKind === 'ask_peer') {
      const asks = store.posts.listPostsByCaseAndKind(caseRecord.id, 'ask', { viewer: 'internal_gather' });
      const askPost = asks.find((p) => p.sourceRunId === srcRunId && p.payload?.inline !== true) ?? null;
      if (!askPost) return { status: 'missing' };
      const askChildRuns = runs.filter((r) => r.triggerPostId === askPost.id);
      if (askChildRuns.some((r) => isActiveRunStatus(r.status))) {
        return { status: 'in_flight' };
      }
      const askBc = store.posts.getGatherBroadcastForSolicit(askPost.id);
      if (!askBc) return { status: 'missing' };
      const returnRun = runs.find(
        (r) => r.triggerPostId === askBc.id && r.memberId === askPost.fromMember,
      ) ?? null;
      if (!returnRun) return { status: 'missing' };
      if (isActiveRunStatus(returnRun.status)) return { status: 'in_flight' };
      if (returnRun.status !== 'completed') return { status: 'missing' };
      const nextReply = store.posts
        .listRepliesForSolicit(askBc.id, { viewer: 'internal_gather' })
        .find((p) => p.sourceRunId === returnRun.id) ?? null;
      const nextPost =
        nextReply ??
        store.posts
          .listPostsByCaseAndKind(caseRecord.id, 'delivery', { viewer: 'internal_gather' })
          .find((p) => p.sourceRunId === returnRun.id) ??
        null;
      if (!nextPost) return { status: 'missing' };
      currentPost = nextPost;
      continue;
    }

    // handover 接棒链路追踪
    const handovers = store.posts.listPostsByCaseAndKind(caseRecord.id, 'handover', { viewer: 'internal_gather' });
    const hoPost = handovers.find((p) => p.sourceRunId === srcRunId) ?? null;
    if (!hoPost) return { status: 'missing' };
    const hoRuns = runs.filter((r) => r.triggerPostId === hoPost.id);
    if (hoRuns.some((r) => isActiveRunStatus(r.status))) {
      return { status: 'in_flight' };
    }
    const hoRun = hoRuns.at(-1) ?? null;
    if (!hoRun || hoRun.status !== 'completed') return { status: 'missing' };
    const nextReply = store.posts
      .listRepliesForSolicit(hoPost.id, { viewer: 'internal_gather' })
      .find((p) => p.sourceRunId === hoRun.id) ?? null;
    const nextPost =
      nextReply ??
      store.posts
        .listPostsByCaseAndKind(caseRecord.id, 'delivery', { viewer: 'internal_gather' })
        .find((p) => p.sourceRunId === hoRun.id) ??
      null;
    if (!nextPost) return { status: 'missing' };
    currentPost = nextPost;
  }
  return { status: 'missing' };
}

function evaluateGatherStatus(caseRecord, solicitPost, store) {
  const required = Array.isArray(solicitPost?.toMembers) ? solicitPost.toMembers : [];
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  const replyPosts = store.posts.listRepliesForSolicit(solicitPost.id, { viewer: 'internal_gather' });

  const replyByMember = new Map();
  for (const p of replyPosts) {
    if (p.kind === 'reply' && p.refPostId === solicitPost.id && p.fromMember) {
      replyByMember.set(p.fromMember, p);
    }
  }
  const runsForQ = runs.filter((r) => r.triggerPostId === solicitPost.id);
  const inFlightMembers = new Set(
    runsForQ.filter((r) => isActiveRunStatus(r.status)).map((r) => r.memberId),
  );

  // 非盲审/盲审 consult 若某席先发回合末 ask_peer/handover，须追踪其最终续接答卷，避免提前误广播或丢弃其他席位的 ask_human
  if (caseRecord?.template === 'consult') {
    for (const memberId of required) {
      const initReply = replyByMember.get(memberId);
      if (!initReply || initReply.payload?.actionError) continue;
      const act = initReply.payload?.action?.action ?? null;
      if (act !== 'ask_peer' && act !== 'handover') continue;
      const resolved = resolveConsultFinalReplyForMember({
        caseRecord,
        initialReply: initReply,
        store,
        runs,
      });
      if (resolved.status === 'in_flight') {
        replyByMember.delete(memberId);
        inFlightMembers.add(memberId);
      } else if (resolved.status === 'reply' && resolved.post) {
        replyByMember.set(memberId, resolved.post);
      } else {
        replyByMember.delete(memberId);
      }
    }
  }

  const missingReplyMembers = required.filter((id) => !replyByMember.has(id));
  const replies = required.map((id) => replyByMember.get(id)).filter(Boolean);

  return {
    required,
    replies,
    missingReplyMembers,
    inFlightMembers,
    allRepliesPresent: required.length > 0 && missingReplyMembers.length === 0,
    anyInFlight: inFlightMembers.size > 0,
  };
}

function findOriginConsultSolicitPost(caseRecord, triggerPost, originTc, getPostByIdInternal) {
  if (caseRecord?.template !== 'consult') return null;
  if (triggerPost?.kind === 'solicit' && triggerPost.caseId === caseRecord.id) {
    return triggerPost;
  }
  const isConsultSolicit = (p) =>
    Boolean(
      p &&
      p.kind === 'solicit' &&
      p.caseId === caseRecord.id &&
      (p.payload?.phase === 'consult' || p.payload?.phase === 'continue'),
    );
  if (Number.isSafeInteger(originTc?.solicitPostId) && originTc.solicitPostId >= 1) {
    const direct = getPostByIdInternal(caseRecord, originTc.solicitPostId);
    if (isConsultSolicit(direct)) {
      return direct;
    }
  }
  const visited = new Set();
  let cur = triggerPost;
  while (cur) {
    if (visited.has(cur.id)) break;
    visited.add(cur.id);
    if (isConsultSolicit(cur)) {
      return cur;
    }
    const nextRefId = cur.refPostId ?? cur.payload?.askPostId ?? null;
    if (!Number.isSafeInteger(nextRefId) || nextRefId < 1) break;
    cur = getPostByIdInternal(caseRecord, nextRefId);
  }
  if (Number.isSafeInteger(caseRecord?.currentQ) && caseRecord.currentQ >= 1) {
    const fallbackQ = getPostByIdInternal(caseRecord, caseRecord.currentQ);
    if (isConsultSolicit(fallbackQ)) {
      return fallbackQ;
    }
  }
  return null;
}

function computeSalonRoundUnanimousMembers(caseRecord, plan, targetRound, store) {
  if (plan?.kind !== 'salon' || plan.end === 'explicit') return [];
  if (!Number.isSafeInteger(targetRound) || targetRound < 1) return [];
  const activeIds = new Set((plan.participants || []).map((m) => m.id));
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  const roundByRunId = new Map();
  for (const r of runs) {
    if (!r || r.status !== 'completed') continue;
    const isSalonTurn = r.input?.turnContext?.stage === 'salon_turn' || r.input?.phase === 'salon_turn';
    if (!isSalonTurn || r.input?.phase === 'ask_reply') continue;
    let runRound = r.input?.turnContext?.round;
    if (!Number.isSafeInteger(runRound) || runRound < 1) {
      const trig = r.triggerPostId ? store.posts.getPostById(r.triggerPostId, { viewer: 'internal_gather' }) : null;
      runRound = Number(trig?.payload?.round ?? 1);
    }
    if (runRound === targetRound) {
      roundByRunId.set(r.id, r);
    }
  }
  if (roundByRunId.size === 0) return [];
  const replies = store.posts
    .listPostsByCaseAndKind(caseRecord.id, 'reply', { viewer: 'external' })
    .filter((p) => p && !p.hidden && !p.blindPending && p.sourceRunId && roundByRunId.has(p.sourceRunId))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const unanimous = new Set();
  for (const reply of replies) {
    if (!activeIds.has(reply.fromMember)) continue;
    const actKind = reply.payload?.action?.action ?? null;
    if (!reply.payload?.actionError && (actKind === 'ask_peer' || actKind === 'handover')) {
      continue;
    }
    const isExplicitComplete =
      actKind === 'complete' &&
      reply.payload.action.implicit !== true &&
      !reply.payload?.actionError;
    if (isExplicitComplete) {
      unanimous.add(reply.fromMember);
    } else {
      unanimous.clear();
    }
  }
  return [...unanimous];
}

function readSalonCarryMeta(run, triggerPost = null) {
  const seatIndex = Number.isSafeInteger(run?.input?.seatIndex)
    ? run.input.seatIndex
    : (Number.isSafeInteger(triggerPost?.payload?.seatIndex) ? triggerPost.payload.seatIndex : null);
  const unanimousMembers = Array.isArray(run?.input?.unanimousMembers)
    ? [...run.input.unanimousMembers]
    : (Array.isArray(triggerPost?.payload?.unanimousMembers) ? [...triggerPost.payload.unanimousMembers] : []);
  return { seatIndex, unanimousMembers };
}

function sanitizeOptionalTurnContext(rawTc) {
  if (!isPlainObject(rawTc)) return undefined;
  const cleaned = {};
  for (const [k, v] of Object.entries(rawTc)) {
    if (v !== undefined && v !== null) cleaned[k] = v;
  }
  try {
    return normalizeTurnContext(cleaned);
  } catch {
    return undefined;
  }
}

/**
 * 创建 4 模板统一 Case 状态推进器。
 */
export function createCaseAdvancer({
  store,
  dispatcher,
  getInstanceId,
  transitionCaseWaiting,
  transitionCaseClosed,
  scheduleLaunchBatch,
  isRunStopping = () => false,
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
  }) {
    const d = dispatcherOverride ?? dispatcher;
    const adapter = d.resolveAdapterForMember(member);
    const effectiveAccess = accessOverride ?? member.access;
    const effectivePurpose = purposeOverride ?? member.purpose;
    const preKeys = caseRecord
      ? d.resolvePreStartExclusiveKeys({
          caseRecord,
          member: { ...member, access: effectiveAccess, purpose: effectivePurpose },
          triggerPost,
          adapter,
        })
      : { sessionKey: null, memoryKey: null };
    const normalizedTc = turnContext ? sanitizeOptionalTurnContext(turnContext) : undefined;
    return {
      memberId: member.id,
      purpose: effectivePurpose,
      access: effectiveAccess,
      adapter,
      workspaceId,
      sessionKey: preKeys.sessionKey,
      memoryKey: preKeys.memoryKey,
      executionSnapshot: d.buildSnapshotForMember(member, adapter),
      input: {
        ...(phase ? { phase } : {}),
        ...(normalizedTc ? { turnContext: normalizedTc } : {}),
        ...inputExtra,
      },
    };
  }

  function tryMakeRunSpec(args) {
    try {
      return { ok: true, spec: makeRunSpec(args) };
    } catch (err) {
      const reason = sanitizeToken(
        err?.details?.reason || (err instanceof ContractError ? err.code : 'worker_preset_missing'),
        'worker_preset_missing',
      );
      return {
        ok: false,
        reason,
        message: err?.message || '构建运行规格失败（预设或驱动不可用）。',
      };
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
    exitFact = null,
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
      const reason = err?.details?.reason || err?.code || defaultReason;
      if (!isStale) {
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

  function makeSingleOutcomeDirective({ caseRecord, settledRun, settledPost, actionEval, stopped = false }) {
    const validDeliveryId =
      settledPost?.kind === 'delivery' && settledPost?.payload?.isValidDelivery !== false
        ? settledPost.id
        : null;
    const anchor = buildAnchor({
      stage: 'single',
      sourceRunId: settledRun.id,
      deliveryPostId: validDeliveryId ?? caseRecord.currentV ?? undefined,
    });
    if (settledRun.status === 'completed' && canSingleAutoCloseOnComplete(actionEval)) {
      return {
        directive: {
          transition: {
            state: 'closed',
            acceptVersion: validDeliveryId,
            summary: '单发委托已完成并交付。',
            exitFact: createExitFact({ class: 'converged', reason: 'single_completed', anchor }),
          },
        },
        launchMeta: null,
        summary: { action: 'closed' },
      };
    }
    if (settledRun.status === 'cancelled' && settledRun.reason === 'cancelled_before_send') {
      return {
        directive: {
          transition: {
            state: 'closed',
            summary: '单发委托在发送前已取消并关闭。',
            exitFact: createExitFact({ class: 'interrupted', reason: 'cancelled_before_send', anchor }),
          },
        },
        launchMeta: null,
        summary: { action: 'closed', reason: 'cancelled_before_send' },
      };
    }
    if (settledRun.status === 'completed') {
      if (stopped) {
        const hasSuccessorAction = Boolean(
          actionEval?.ok &&
          (actionEval.action?.action === 'ask_peer' || actionEval.action?.action === 'handover'),
        );
        if (hasSuccessorAction) {
          return {
            directive: makeWaitDirective('interrupted', 'stopped_during_settlement', anchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'stopped_during_settlement' },
          };
        }
        const reason = actionEval?.ok === false
          ? resolveActionErrorReason(actionEval)
          : (actionEval?.action?.action === 'ask_human' ? 'ask_human' : 'stopped_during_settlement');
        const exitClass = reason === 'stopped_during_settlement' ? 'interrupted' : 'needs_ruling';
        const finalAnchor = reason === 'ask_human'
          ? buildAnchor({ ...anchor, askerMemberIds: [settledRun.memberId] })
          : anchor;
        return {
          directive: makeWaitDirective(exitClass, reason, finalAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      const reason = actionEval?.ok === false
        ? resolveActionErrorReason(actionEval)
        : (actionEval?.action?.action || 'action_required');
      const finalAnchor = reason === 'ask_human'
        ? buildAnchor({ ...anchor, askerMemberIds: [settledRun.memberId] })
        : anchor;
      return {
        directive: makeWaitDirective('needs_ruling', reason, finalAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason },
      };
    }
    const reason = stopped ? 'stopped_during_settlement' : `run_${settledRun.status}`;
    const exitClass = stopped || settledRun.status === 'cancelled' ? 'interrupted' : 'fault';
    return {
      directive: makeWaitDirective(exitClass, reason, anchor),
      launchMeta: null,
      summary: { action: 'waiting', reason },
    };
  }

  /**
   * 纯指令版 ask_peer 答卷汇合与返航预留规划（零写库，供单事务 commitRunSettlementAndAdvance 调用）。
   */
  function planAskGatherAndReturn({ caseRecord, askPost, settledRun = null, existingBroadcast = null }) {
    const parentTc = isPlainObject(askPost?.payload?.turnContext)
      ? sanitizeOptionalTurnContext(askPost.payload.turnContext)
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
          return {
            directive: makeWaitDirective('fault', 'peer_ask_incomplete', baseAnchor, {
              refundHoldPostId: askPost.id,
              refundHold: true,
            }),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'peer_ask_incomplete' },
          };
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
        return {
          directive: makeWaitDirective('needs_ruling', reason, baseAnchor, {
            broadcast: bcDirective,
            refundHoldPostId: askPost.id,
            refundHold: true,
          }),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
    }

    const returnMember = findCaseMember(caseRecord, askPost.fromMember);
    if (!returnMember) {
      return {
        directive: makeWaitDirective('fault', 'return_member_missing', baseAnchor, {
          ...(bcDirective ? { broadcast: bcDirective } : {}),
          refundHoldPostId: askPost.id,
          refundHold: true,
        }),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'return_member_missing' },
      };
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
      inputExtra: {
        askPostId: askPost.id,
        gatherPostId: broadcastPost ? broadcastPost.id : '$broadcast',
        origPhase: askPost.payload?.returnPhase ?? null,
        ...(askPost.payload?.returnDeliveryPostId ? { deliveryPostId: askPost.payload.returnDeliveryPostId } : {}),
        ...salonMeta,
      },
    });
    if (!specRes.ok) {
      return {
        directive: makeWaitDirective('fault', specRes.reason, baseAnchor, {
          ...(bcDirective ? { broadcast: bcDirective } : {}),
          // 预设/驱动暂缺属可恢复故障：保留 returnHold，待恢复预设后续跑可重试 ask_return
          refundHold: false,
        }),
        launchMeta: null,
        summary: { action: 'waiting', reason: specRes.reason },
      };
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
        onReserveFailureExitFact: (reserveErr) =>
          createExitFact({
            class: reserveErr?.reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
            reason: sanitizeToken(reserveErr?.reason, 'return_reserve_failed'),
            anchor: baseAnchor,
          }),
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

  /**
   * 同步消费暂停期间答齐/失联的 return_holds_json（仅在 resume 路径调用，不在事务回调内）。
   * - 广播发布与返航 Run 预留收口为单事务（publishBroadcastAndReserve），失败即整事务回滚；
   * - 预留遇 stale 或临时 waiting 时不退 hold；多条答齐 hold 时保留其余 hold，仅在确认不再返航或无效 askPost 时退 hold；
   * - 若 resumeInput.message 非空，透传进 ask_return run input.message。
   */
  function settlePendingReturnHoldsOnResume({ fresh, next, resumeInput = null, controlPost = null }) {
    const holds = isPlainObject(fresh?.returnHolds) ? Object.entries(fresh.returnHolds) : [];
    const resumeMessage = typeof resumeInput?.message === 'string' && resumeInput.message.trim()
      ? resumeInput.message.trim()
      : null;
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
          if (launched) {
            // 已有另一条答齐 hold 在本轮返航启动；严禁静默退费丢弃其余待返航 hold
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
            const bcToPublish = planned.directive.broadcast && !existingBc
              ? planned.directive.broadcast
              : null;
            // 若原广播帖已有启前阻断并归还 hold 的 ask_return 记录，复用本轮 resume 控制帖 ID 以避开 UNIQUE(trigger_post_id, member_id)
            const hasPriorBcAttempt = Boolean(
              existingBc &&
              (latestForAsk.runs || []).some(
                (r) => r.triggerPostId === existingBc.id && r.memberId === askPost.fromMember,
              ),
            );
            const reserveTriggerPostId = hasPriorBcAttempt && controlPost?.id
              ? controlPost.id
              : existingBc?.id;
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
              if (!(err instanceof ContractError)) {
                throw err;
              }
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

  /**
   * 事务提交后将 reservedRuns 装配为 launchOneRun 批次（零写库、零异常抛出至事务）。
   */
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

  /**
   * 纯指令版齐卷判定与后继预留（review_loop / consult / salon_blind 统一入口）。
   */
  function planGatherDirective({ caseRecord, plan, solicitPost, triggerRun = null }) {
    const existingBroadcast = getExistingGatherBroadcast(caseRecord, solicitPost.id);
    if (existingBroadcast) {
      return { directive: null, launchMeta: null, summary: { action: 'already_gathered', broadcastPost: existingBroadcast } };
    }
    const gather = evaluateGatherStatus(caseRecord, solicitPost, store);
    const deliveryPostId = solicitPost.payload?.deliveryPostId ?? caseRecord.currentV ?? undefined;
    const rawCycle = solicitPost.payload?.turnContext?.cycle ?? triggerRun?.input?.turnContext?.cycle;
    const cycle = Number.isSafeInteger(rawCycle) && rawCycle >= 0 ? rawCycle : undefined;
    const solicitStage = caseRecord.template === 'consult'
      ? 'consult'
      : (caseRecord.template === 'salon' ? 'salon_blind' : 'review');

    if (!gather.allRepliesPresent) {
      if (!gather.anyInFlight) {
        const reason = caseRecord.template === 'review_loop' ? 'review_incomplete' : 'partial_failure';
        return {
          directive: makeWaitDirective(
            'fault',
            reason,
            buildAnchor({ stage: solicitStage, cycle, deliveryPostId, solicitPostId: solicitPost.id }),
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      return { directive: null, launchMeta: null, summary: { action: 'awaiting_more_replies' } };
    }

    const repliesSnapshot = buildGatherRepliesSnapshot(gather.replies);
    const bcTargets = plan.kind === 'review_loop' && plan.lead ? [plan.lead.id] : [];
    const bcDirective = {
      refPostId: solicitPost.id,
      fromMember: null,
      toMembers: bcTargets,
      payload: {
        kind: 'gather',
        solicitPostId: solicitPost.id,
        deliveryPostId: deliveryPostId ?? null,
        independentReview: solicitPost.payload?.independentReview === true,
        replyPostIds: gather.replies.map((p) => p.id),
        replies: repliesSnapshot,
      },
    };

    // consult：齐卷后统一检查 actionError → ask_human → consult_gathered（修复吞错与吞问）
    if (caseRecord.template === 'consult') {
      const consultAnchor = buildAnchor({ stage: 'consult', solicitPostId: solicitPost.id, deliveryPostId });
      const errReply = gather.replies.find((r) => r.payload?.actionError);
      if (errReply) {
        const errCode = errReply.payload.actionError.code;
        const reason = mapGatherActionErrorReason(errCode);
        return {
          directive: makeWaitDirective('needs_ruling', reason, consultAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      const askInfo = collectAskHumanRefs(gather.replies);
      if (askInfo.hasAskHuman) {
        return {
          directive: makeWaitDirective(
            'needs_ruling',
            'ask_human',
            buildAnchor({
              ...consultAnchor,
              questionPostIds: askInfo.questionPostIds,
              askerMemberIds: askInfo.askerMemberIds,
            }),
            { broadcast: bcDirective },
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'ask_human' },
        };
      }
      return {
        directive: makeWaitDirective('converged', 'consult_gathered', consultAnchor, { broadcast: bcDirective }),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'consult_gathered' },
      };
    }

    // salon_blind：先检查 actionError（修正原 anyStop 越过 actionError 顺序缺陷）→ ask_human → 严禁单席 complete 早停 → round=2
    if (caseRecord.template === 'salon') {
      const blindAnchor = buildAnchor({ stage: 'salon_blind', solicitPostId: solicitPost.id });
      const errReply = gather.replies.find((r) => r.payload?.actionError);
      if (errReply) {
        const reason = mapGatherActionErrorReason(errReply.payload.actionError.code);
        return {
          directive: makeWaitDirective('needs_ruling', reason, blindAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      const askInfo = collectAskHumanRefs(gather.replies);
      if (askInfo.hasAskHuman) {
        return {
          directive: makeWaitDirective(
            'needs_ruling',
            'ask_human',
            buildAnchor({
              ...blindAnchor,
              questionPostIds: askInfo.questionPostIds,
              askerMemberIds: askInfo.askerMemberIds,
            }),
            { broadcast: bcDirective },
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'ask_human' },
        };
      }
      if (plan.maxRounds !== null && 2 > plan.maxRounds) {
        return {
          directive: makeWaitDirective('needs_ruling', 'max_rounds_reached', blindAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'max_rounds_reached' },
        };
      }
      const nextMember = plan.participants[0];
      const turnSolicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: [nextMember.id],
        refPostId: '$broadcast',
        payload: {
          independentReview: false,
          phase: 'salon_turn',
          round: 2,
          seatIndex: 0,
          unanimousMembers: [],
          gatherPostId: '$broadcast',
        },
      };
      const specRes = tryMakeRunSpec({
        caseRecord,
        triggerPost: turnSolicitSpec,
        member: nextMember,
        phase: 'salon_turn',
        turnContext: { stage: 'salon_turn', round: 2, broadcastPostId: '$broadcast' },
        accessOverride: 'read',
        inputExtra: {
          gatherPostId: '$broadcast',
          seatIndex: 0,
          unanimousMembers: [],
        },
      });
      if (!specRes.ok) {
        return {
          directive: makeWaitDirective('fault', specRes.reason, blindAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason: specRes.reason },
        };
      }
      return {
        directive: {
          broadcast: bcDirective,
          reserve: {
            triggerPost: turnSolicitSpec,
            runs: [specRes.spec],
          },
          onReserveFailureExitFact: (reserveErr) =>
            createExitFact({
              class: reserveErr?.reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
              reason: sanitizeToken(reserveErr?.reason, 'reserve_failed'),
              anchor: blindAnchor,
            }),
        },
        launchMeta: {
          kind: 'salon_turn',
          replies: repliesSnapshot,
        },
        summary: { action: 'gathered_and_reserved' },
      };
    }

    // review_loop：统一经 evaluateReviewGather 5 级优先级仲裁（零正则猜结论）
    const deliveryPost = deliveryPostId ? getPostByIdInternal(caseRecord, deliveryPostId) : null;
    const hasValidDelivery = isValidDeliveryPost(deliveryPost);
    const reviewBasis = hasValidDelivery
      ? (deliveryPost?.payload?.reviewBasis ?? null)
      : { kind: 'unavailable', reason: 'delivery_missing' };
    const reviewAnchor = buildAnchor({
      stage: 'review',
      cycle,
      deliveryPostId,
      solicitPostId: solicitPost.id,
    });
    const reworksUsed = countReworksUsed(caseRecord);
    const evalRes = evaluateReviewGather({
      plan,
      replies: gather.replies,
      reworksUsed,
      maxReworks: plan.maxReworks,
      remainingRuns: caseRecord.remainingRuns,
      reviewBasis,
      anchor: reviewAnchor,
    });

    if (!hasValidDelivery && (evalRes.decision === 'rework' || evalRes.exitFact?.reason === 'review_approved')) {
      const missingExit = createExitFact({
        class: 'needs_ruling',
        reason: 'delivery_missing',
        anchor: reviewAnchor,
      });
      return {
        directive: {
          broadcast: bcDirective,
          transition: {
            state: 'waiting',
            reason: 'delivery_missing',
            exitFact: missingExit,
          },
        },
        launchMeta: null,
        summary: { action: 'waiting', reason: 'delivery_missing' },
      };
    }

    if (evalRes.decision === 'wait') {
      return {
        directive: {
          broadcast: bcDirective,
          transition: {
            state: 'waiting',
            reason: evalRes.exitFact.reason,
            exitFact: evalRes.exitFact,
          },
        },
        launchMeta: null,
        summary: { action: 'waiting', reason: evalRes.exitFact.reason },
      };
    }

    // decision === 'rework'
    const wsReusable = isCaseWorktreeReusable(caseRecord);
    const reworkProducer = resolveReworkProducer(caseRecord, plan, deliveryPost);
    if (!wsReusable || !reworkProducer) {
      const reason = reworkProducer ? 'workspace_busy' : 'writable_author_missing';
      return {
        directive: makeWaitDirective('fault', reason, reviewAnchor, { broadcast: bcDirective }),
        launchMeta: null,
        summary: { action: 'waiting', reason },
      };
    }
    const effectiveAuthor = { ...reworkProducer, purpose: 'implement', access: 'write' };
    const ownedWt = findOwnedWorktree(caseRecord);
    const nextCycle = maxExistingReworkCycle(caseRecord) + 1;
    const specRes = tryMakeRunSpec({
      caseRecord,
      triggerPost: null,
      member: effectiveAuthor,
      phase: 'rework',
      turnContext: {
        stage: 'rework',
        cycle: nextCycle,
        ...(deliveryPostId ? { deliveryPostId } : {}),
        solicitPostId: solicitPost.id,
        broadcastPostId: '$broadcast',
      },
      workspaceId: ownedWt?.id ?? null,
      inputExtra: {
        gatherPostId: '$broadcast',
        deliveryPostId: deliveryPostId ?? null,
        fromReviewQ: solicitPost.id,
      },
    });
    if (!specRes.ok) {
      return {
        directive: makeWaitDirective('fault', specRes.reason, reviewAnchor, { broadcast: bcDirective }),
        launchMeta: null,
        summary: { action: 'waiting', reason: specRes.reason },
      };
    }

    return {
      directive: {
        broadcast: bcDirective,
        reserve: {
          useBroadcastPostId: true,
          runs: [specRes.spec],
        },
        onReserveFailureExitFact: (reserveErr) =>
          createExitFact({
            class: reserveErr?.reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
            reason: sanitizeToken(reserveErr?.reason, 'reserve_failed'),
            anchor: reviewAnchor,
          }),
      },
      launchMeta: {
        kind: 'rework',
        deliveryPost,
        replies: repliesSnapshot,
        requireExistingWorkspace: caseRecord.config?.workspace?.mode !== 'direct',
      },
      summary: { action: 'gathered_and_reserved' },
    };
  }

  /**
   * 构造 review_loop 盲审 R_k 派发指令（仅向 plan.reviewers 派发，严禁纳入 advisor）。
   */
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
    const solicitSpec = {
      kind: 'solicit',
      fromMember: null,
      toMembers: reviewers.map((m) => m.id),
      refPostId: deliveryPostId,
      payload: {
        independentReview: true,
        phase: 'review',
        deliveryPostId,
        turnContext: {
          stage: 'review',
          ...(Number.isSafeInteger(cycle) && cycle >= 0 ? { cycle } : {}),
          ...(deliveryPostId ? { deliveryPostId } : {}),
        },
      },
    };
    const specsRes = tryMakeRunSpecs(
      reviewers.map((m) => ({
        caseRecord,
        triggerPost: solicitSpec,
        member: m,
        phase: 'review',
        turnContext: {
          stage: 'review',
          ...(Number.isSafeInteger(cycle) && cycle >= 0 ? { cycle } : {}),
          ...(deliveryPostId ? { deliveryPostId } : {}),
        },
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
          createExitFact({
            class: reserveErr?.reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
            reason: sanitizeToken(reserveErr?.reason, 'reserve_failed'),
            anchor,
          }),
      },
      launchMeta: {
        kind: 'review',
        deliveryPost,
      },
      summary: { action: 'launched_review' },
    };
  }

  /**
   * 结算完成后的纯指令推进规划（在 commitRunSettlementAndAdvance 短事务内调用：零 I/O、零嵌套事务）。
   */
  function planAdvanceAfterRunSettled({
    caseRecord,
    settledRun,
    settledPost,
    triggerPost,
    actionEval,
    reworkDecision = null,
    stoppedDuringSettlement = false,
  }) {
    if (!caseRecord || caseRecord.state !== 'running') {
      return { directive: null, launchMeta: null, summary: { action: 'sealed_not_running', reason: caseRecord?.state || 'missing' } };
    }
    if (settledRun.segment !== caseRecord.segment) {
      return { directive: null, launchMeta: null, summary: { action: 'stale_segment', reason: 'segment_mismatch' } };
    }
    if (triggerPost?.kind === 'ask' && triggerPost.payload?.inline === true) {
      return { directive: null, launchMeta: null, summary: { action: 'inline_peer_handled' } };
    }

    const plan = compilePlan(caseRecord);
    const originTc = resolveOriginTurnContext(caseRecord, settledRun, triggerPost);
    const currentAnchor = buildAnchor({
      stage: originTc.stage,
      cycle: originTc.cycle,
      sourceRunId: settledRun.id,
      deliveryPostId: originTc.deliveryPostId ?? caseRecord.currentV ?? undefined,
      solicitPostId: originTc.solicitPostId ?? (triggerPost?.kind === 'solicit' ? triggerPost.id : undefined),
      broadcastPostId: originTc.broadcastPostId,
    });

    if (stoppedDuringSettlement) {
      if (caseRecord.template === 'single') {
        return makeSingleOutcomeDirective({ caseRecord, settledRun, settledPost, actionEval, stopped: true });
      }
      return {
        directive: makeWaitDirective('interrupted', 'stopped_during_settlement', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'stopped_during_settlement' },
      };
    }

    // 未释放 unknown 占位拦截：自动推进路径与 resume 一致，严禁在 release 前自动重派、预留后继或收敛关闭
    const unresolvedIds = getUnresolvedRunIds(caseRecord);
    if (unresolvedIds.some((id) => id !== settledRun.id)) {
      return {
        directive: makeWaitDirective('fault', 'unresolved_runs', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'unresolved_runs' },
      };
    }

    const guardNoReserveIfUnresolved = (result) => {
      if (unresolvedIds.length === 0 || !result) return result;
      const wouldProceed =
        Boolean(result.directive?.reserve) ||
        result.directive?.transition?.state === 'closed' ||
        result.launchMeta?.kind === 'pending_handover';
      if (!wouldProceed) return result;
      return {
        directive: makeWaitDirective('fault', 'unresolved_runs', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'unresolved_runs' },
      };
    };

    // 回合末 ask_peer 子答卷汇合 → 写 broadcast → 消费 returnHold 回到原发问者并严格继承 (stage, cycle)
    if (triggerPost?.kind === 'ask' && triggerPost.payload?.inline !== true) {
      return guardNoReserveIfUnresolved(planAskGatherAndReturn({ caseRecord, askPost: triggerPost, settledRun }));
    }

    const isBlindSolicit = triggerPost?.kind === 'solicit' && triggerPost.payload?.independentReview === true;
    const isReworkStage = originTc.stage === 'rework' || settledRun.input?.phase === 'rework';
    const originConsultSolicit =
      caseRecord.template === 'consult' && !isReworkStage
        ? findOriginConsultSolicitPost(caseRecord, triggerPost, originTc, getPostByIdInternal)
        : null;
    const isNonBlindConsultSolicit =
      caseRecord.template === 'consult' &&
      !isReworkStage &&
      Boolean(originConsultSolicit) &&
      originConsultSolicit.payload?.independentReview !== true;

    function tryPlanEndTurnPeerAction({ allowEarlyExit = true } = {}) {
      // 畸形显式动作、被内核规则拒绝的动作或超长截断未闭合动作（未执行）：保留报告并转 waiting
      if (allowEarlyExit && actionEval && actionEval.ok === false && actionEval.hasAction) {
        const reason = resolveActionErrorReason(actionEval);
        return {
          directive: makeWaitDirective('needs_ruling', reason, currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }

      if (settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'ask_peer') {
        const askPlan = planEndTurnAskPeerDirective({
          dispatcher,
          caseRecord,
          run: settledRun,
          evaluation: actionEval,
          triggerPost,
        });
        if (!askPlan.ok) {
          const exitClass = askPlan.code === 'worker_preset_missing' || askPlan.code === 'member_not_found'
            ? 'fault'
            : 'needs_ruling';
          return {
            directive: makeWaitDirective(exitClass, askPlan.code || 'peer_ask_rejected', currentAnchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: askPlan.code || 'peer_ask_rejected' },
          };
        }
        return {
          directive: {
            reserve: askPlan.reserve,
            onReserveFailureExitFact: (reserveErr) =>
              createExitFact({
                class: reserveErr?.reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
                reason: sanitizeToken(reserveErr?.reason, 'reserve_failed'),
                anchor: currentAnchor,
              }),
          },
          launchMeta: { kind: 'peer_ask' },
          summary: { action: 'launched_peer_ask' },
        };
      }

      if (settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'handover') {
        return {
          directive: null,
          launchMeta: { kind: 'pending_handover', evaluation: actionEval, triggerPost },
          summary: { action: 'pending_handover', evaluation: actionEval },
        };
      }

      if (allowEarlyExit && settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'ask_human') {
        return {
          directive: makeWaitDirective(
            'needs_ruling',
            'ask_human',
            buildAnchor({ ...currentAnchor, askerMemberIds: [settledRun.memberId] }),
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'ask_human' },
        };
      }
      return null;
    }

    // 非盲审 consult 结算（含 ask_return / handover 返航）仅先处理合法直连动作；
    // actionError 与 ask_human 须待全部必答席齐卷落唯一广播后再按优先级统一仲裁
    if (isNonBlindConsultSolicit) {
      const peerPlan = tryPlanEndTurnPeerAction({ allowEarlyExit: false });
      if (peerPlan) return guardNoReserveIfUnresolved(peerPlan);
    }

    // 独立盲审 / consult（含 ask_return / handover 回流原 Q）/ salon_blind 齐卷广播入口
    const gatherSolicitPost =
      originConsultSolicit ??
      (triggerPost?.kind === 'solicit' &&
      (triggerPost.payload?.independentReview === true ||
        (caseRecord.template === 'review_loop' && triggerPost.payload?.phase === 'review') ||
        (caseRecord.template === 'salon' && triggerPost.payload?.phase === 'salon_blind'))
        ? triggerPost
        : null);
    if (gatherSolicitPost) {
      return guardNoReserveIfUnresolved(
        planGatherDirective({ caseRecord, plan, solicitPost: gatherSolicitPost, triggerRun: settledRun }),
      );
    }

    const peerPlan = tryPlanEndTurnPeerAction();
    if (peerPlan) return guardNoReserveIfUnresolved(peerPlan);

    // 返工阶段结算（涵盖直派 rework、ask_return 回返与 handover 接棒；不再因返航/交棒绕过返工结算）
    if (isReworkStage) {
      if (settledRun.status !== 'completed') {
        const exitClass = settledRun.status === 'cancelled' ? 'interrupted' : 'fault';
        const reason = `rework_${settledRun.status}`;
        return {
          directive: makeWaitDirective(exitClass, reason, currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      if (caseRecord.template === 'review_loop' && !isValidDeliveryPost(settledPost) && !reworkDecision) {
        return {
          directive: makeWaitDirective('needs_ruling', 'continue_completed', currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'continue_completed' },
        };
      }
      if (caseRecord.template === 'review_loop' && isNewProtocolCase(caseRecord) && reworkDecision) {
        if (reworkDecision.decision === 'wait') {
          const ef = reworkDecision.exitFact;
          const patchedAnchor = buildAnchor({
            ...ef.anchor,
            cycle: originTc.cycle ?? ef.anchor.cycle,
            sourceRunId: settledRun.id,
            deliveryPostId: originTc.deliveryPostId ?? caseRecord.currentV ?? ef.anchor.deliveryPostId,
            broadcastPostId: originTc.broadcastPostId ?? ef.anchor.broadcastPostId,
            ...(ef.reason === 'ask_human' ? { askerMemberIds: [settledRun.memberId] } : {}),
          });
          return {
            directive: {
              transition: {
                state: 'waiting',
                reason: ef.reason,
                exitFact: createExitFact({ class: ef.class, reason: ef.reason, anchor: patchedAnchor }),
              },
            },
            launchMeta: null,
            summary: { action: 'waiting', reason: ef.reason },
          };
        }
        // decision === 'review'：仅真实有效交付同段自动进入 R_{k+1}（零打扰 Coordinator、不递增 segment）
        if (!isValidDeliveryPost(settledPost)) {
          return {
            directive: makeWaitDirective('needs_ruling', 'continue_completed', currentAnchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'continue_completed' },
          };
        }
        return guardNoReserveIfUnresolved(planLaunchBlindReview({
          caseRecord,
          plan,
          deliveryPost: settledPost,
          cycle: originTc.cycle ?? maxExistingReworkCycle(caseRecord),
          sourceRunId: settledRun.id,
        }));
      }
      return {
        directive: makeWaitDirective('needs_ruling', 'rework_completed', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'rework_completed' },
      };
    }

    if (caseRecord.template === 'single') {
      return guardNoReserveIfUnresolved(makeSingleOutcomeDirective({ caseRecord, settledRun, settledPost, actionEval, stopped: false }));
    }

    if (caseRecord.template === 'consult') {
      const anyOtherActive = (caseRecord.runs || []).some(
        (r) => r.id !== settledRun.id && isActiveRunStatus(r.status),
      );
      if (!anyOtherActive) {
        const isOk = settledRun.status === 'completed';
        const exitClass = isOk ? 'converged' : (settledRun.status === 'cancelled' ? 'interrupted' : 'fault');
        const reason = isOk ? 'consult_completed' : `run_${settledRun.status}`;
        return {
          directive: makeWaitDirective(exitClass, reason, currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      return { directive: null, launchMeta: null, summary: { action: 'awaiting_other_runs' } };
    }

    // review_loop：仅真实有效交付（implement / ask_return / handover 写交付）才自动进入盲审 R1，非交付 reply 干净停 waiting
    if (caseRecord.template === 'review_loop') {
      if (settledRun.status !== 'completed') {
        const exitClass = settledRun.status === 'cancelled' ? 'interrupted' : 'fault';
        const reason = `implement_${settledRun.status}`;
        return {
          directive: makeWaitDirective(exitClass, reason, currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      if (settledRun.access !== 'write' || !isValidDeliveryPost(settledPost)) {
        return {
          directive: makeWaitDirective('needs_ruling', 'continue_completed', currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'continue_completed' },
        };
      }
      return guardNoReserveIfUnresolved(planLaunchBlindReview({
        caseRecord,
        plan,
        deliveryPost: settledPost,
        cycle: originTc.cycle ?? 0,
        sourceRunId: settledRun.id,
      }));
    }

    // salon 公开轮推进：默认 unanimous 按成员身份在同一完整公开轮全员显式 complete 才收敛，explicit 兼容单席收口
    if (caseRecord.template === 'salon') {
      if (settledRun.status !== 'completed') {
        const exitClass = settledRun.status === 'cancelled' ? 'interrupted' : 'fault';
        const reason = `run_${settledRun.status}`;
        return {
          directive: makeWaitDirective(exitClass, reason, currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      const isExplicitComplete =
        actionEval?.ok === true &&
        actionEval.action?.action === 'complete' &&
        actionEval.action.implicit !== true;

      if (plan.end === 'explicit') {
        if (isExplicitComplete) {
          return {
            directive: makeWaitDirective('converged', 'salon_completed', currentAnchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'salon_completed' },
          };
        }
      } else {
        // unanimous：排除 advisors，普通发言/隐式完成清零合议计数，同一成员不可重复凑数
        const activeIds = new Set(plan.participants.map((m) => m.id));
        const { unanimousMembers: prevUnanimous } = readSalonCarryMeta(settledRun, triggerPost);
        const nextUnanimousSet = new Set(prevUnanimous.filter((id) => activeIds.has(id)));
        if (activeIds.has(settledRun.memberId)) {
          if (isExplicitComplete) {
            nextUnanimousSet.add(settledRun.memberId);
          } else {
            nextUnanimousSet.clear();
          }
        }
        if (plan.participants.length > 0 && nextUnanimousSet.size === plan.participants.length) {
          return {
            directive: makeWaitDirective('converged', 'salon_converged', currentAnchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'salon_converged' },
          };
        }
        const participants = plan.participants;
        const { seatIndex: carriedIdx } = readSalonCarryMeta(settledRun, triggerPost);
        const foundIdx = participants.findIndex((m) => m.id === settledRun.memberId);
        const curSeatIdx = carriedIdx !== null ? carriedIdx : (foundIdx >= 0 ? foundIdx : 0);
        const isRoundWrap = curSeatIdx + 1 >= participants.length;
        const nextSeatIdx = (curSeatIdx + 1) % participants.length;
        const curRound = Number(originTc.round ?? triggerPost?.payload?.round ?? 1);
        const nextRound = isRoundWrap ? curRound + 1 : curRound;
        const carryUnanimous = isRoundWrap ? [] : [...nextUnanimousSet];

        if (plan.maxRounds !== null && nextRound > plan.maxRounds) {
          return {
            directive: makeWaitDirective('needs_ruling', 'max_rounds_reached', currentAnchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'max_rounds_reached' },
          };
        }
        const nextMember = participants[nextSeatIdx];
        const latestBc = getLatestBroadcastPost(caseRecord);
        const publishedReplies = collectPublishedSalonReplies(caseRecord, {
          latestBc,
          latestReply: settledPost,
        });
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
            unanimousMembers: carryUnanimous,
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
            unanimousMembers: carryUnanimous,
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
              createExitFact({
                class: reserveErr?.reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
                reason: sanitizeToken(reserveErr?.reason, 'reserve_failed'),
                anchor: currentAnchor,
              }),
          },
          launchMeta: {
            kind: 'salon_turn',
            replies: publishedReplies,
          },
          summary: { action: 'launched_salon_turn' },
        };
      }

      // explicit 模式未触发 complete：按逻辑轮转推进下一活跃席
      const participants = plan.participants;
      const { seatIndex: carriedIdx } = readSalonCarryMeta(settledRun, triggerPost);
      const foundIdx = participants.findIndex((m) => m.id === settledRun.memberId);
      const curSeatIdx = carriedIdx !== null ? carriedIdx : (foundIdx >= 0 ? foundIdx : 0);
      const isRoundWrap = curSeatIdx + 1 >= participants.length;
      const nextSeatIdx = (curSeatIdx + 1) % participants.length;
      const curRound = Number(originTc.round ?? triggerPost?.payload?.round ?? 1);
      const nextRound = isRoundWrap ? curRound + 1 : curRound;
      if (plan.maxRounds !== null && nextRound > plan.maxRounds) {
        return {
          directive: makeWaitDirective('needs_ruling', 'max_rounds_reached', currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'max_rounds_reached' },
        };
      }
      const nextMember = participants[nextSeatIdx];
      const latestBc = getLatestBroadcastPost(caseRecord);
      const publishedReplies = collectPublishedSalonReplies(caseRecord, {
        latestBc,
        latestReply: settledPost,
      });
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
          unanimousMembers: [],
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
          unanimousMembers: [],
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
            createExitFact({
              class: reserveErr?.reason === 'budget_exhausted' ? 'needs_ruling' : 'fault',
              reason: sanitizeToken(reserveErr?.reason, 'reserve_failed'),
              anchor: currentAnchor,
            }),
        },
        launchMeta: {
          kind: 'salon_turn',
          replies: publishedReplies,
        },
        summary: { action: 'launched_salon_turn' },
      };
    }

    if (settledRun.status !== 'completed') {
      const exitClass = settledRun.status === 'cancelled' ? 'interrupted' : 'fault';
      return {
        directive: makeWaitDirective(exitClass, `run_${settledRun.status}`, currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: `run_${settledRun.status}` },
      };
    }
    return { directive: null, launchMeta: null, summary: { action: 'noop' } };
  }

  /**
   * 兼容同步入口（供直接测试 advancer 的调用方使用）：执行 planAdvanceAfterRunSettled 返回的指令。
   */
  function advanceAfterRunSettledSync(args) {
    const planned = planAdvanceAfterRunSettled(args);
    const { directive, launchMeta, summary } = planned;
    if (!directive) return summary;
    const caseRecord = args.caseRecord;
    let broadcastPost = null;
    if (directive.broadcast) {
      const bcRes = store.publishBroadcast({
        caseId: caseRecord.id,
        segment: caseRecord.segment,
        ...directive.broadcast,
      });
      broadcastPost = bcRes.post;
    }
    if (directive.refundHoldPostId !== undefined && directive.refundHoldPostId !== null) {
      store.refundBudget({
        caseId: caseRecord.id,
        amount: 0,
        holdPostId: directive.refundHoldPostId,
        refundHold: directive.refundHold !== false,
      });
    }
    if (directive.reserve) {
      const bcId = broadcastPost?.id ?? null;
      const replaceBc = (v) => (v === '$broadcast' && bcId !== null ? bcId : v);
      let triggerPost = directive.reserve.triggerPost ?? null;
      if (triggerPost && bcId !== null) {
        const tpPayload = isPlainObject(triggerPost.payload) ? { ...triggerPost.payload } : {};
        if (tpPayload.gatherPostId === '$broadcast') tpPayload.gatherPostId = bcId;
        if (isPlainObject(tpPayload.turnContext) && tpPayload.turnContext.broadcastPostId === '$broadcast') {
          tpPayload.turnContext = { ...tpPayload.turnContext, broadcastPostId: bcId };
        }
        triggerPost = { ...triggerPost, refPostId: replaceBc(triggerPost.refPostId ?? null), payload: tpPayload };
      }
      const runs = (directive.reserve.runs ?? []).map((spec) => {
        if (!bcId || !isPlainObject(spec?.input)) return spec;
        const nextInput = { ...spec.input };
        if (nextInput.gatherPostId === '$broadcast') nextInput.gatherPostId = bcId;
        if (isPlainObject(nextInput.turnContext) && nextInput.turnContext.broadcastPostId === '$broadcast') {
          nextInput.turnContext = { ...nextInput.turnContext, broadcastPostId: bcId };
        }
        return { ...spec, input: nextInput };
      });
      const rsv = reserveRunsOrWait({
        caseRecord,
        triggerPostId: triggerPost ? null : (directive.reserve.useBroadcastPostId && bcId ? bcId : replaceBc(directive.reserve.triggerPostId ?? null)),
        triggerPost,
        expectedSegment: caseRecord.segment,
        runs,
        useReturnHoldPostId: directive.reserve.useReturnHoldPostId ?? null,
      });
      if (!rsv.ok) {
        return { action: 'waiting', reason: rsv.reason };
      }
      return {
        ...summary,
        broadcastPost,
        launchItems: materializeLaunchItems({
          caseRecord,
          advanceResult: {
            reservedRuns: rsv.reserved.runs,
            triggerPost: rsv.reserved.triggerPost ?? broadcastPost,
            broadcastPost,
          },
          launchMeta,
        }),
      };
    }
    if (directive.transition?.state === 'waiting') {
      transitionCaseWaiting(caseRecord, directive.transition.reason, {
        expectedSegment: caseRecord.segment,
        exitFact: directive.transition.exitFact ?? null,
        sourceRunId: args.settledRun?.id ?? null,
      });
    } else if (directive.transition?.state === 'closed') {
      transitionCaseClosed(caseRecord, {
        acceptVersion: directive.transition.acceptVersion,
        summary: directive.transition.summary,
        expectedSegment: caseRecord.segment,
      });
    }
    return { ...summary, ...(broadcastPost ? { broadcastPost } : {}) };
  }

  async function launchReworkI2({
    caseRecord,
    gatherPost,
    triggerPost = null,
    deliveryPostId,
    message = null,
    segment = null,
    cycle = null,
  }) {
    const plan = compilePlan(caseRecord);
    const effectiveDeliveryId = deliveryPostId ?? gatherPost.payload?.deliveryPostId ?? caseRecord.currentV ?? null;
    const deliveryPost = effectiveDeliveryId ? getPostByIdInternal(caseRecord, effectiveDeliveryId) : null;
    const rawAuthor = resolveReworkProducer(caseRecord, plan, deliveryPost);
    const targetSegment = Number.isSafeInteger(segment) ? segment : caseRecord.segment;
    const nextCycle = Number.isSafeInteger(cycle) && cycle >= 1 ? cycle : maxExistingReworkCycle(caseRecord) + 1;
    const baseAnchor = buildAnchor({
      stage: 'rework',
      cycle: nextCycle,
      deliveryPostId: effectiveDeliveryId ?? undefined,
      broadcastPostId: gatherPost.id,
    });
    if (getUnresolvedRunIds(caseRecord).length > 0) {
      transitionCaseWaiting(caseRecord, 'unresolved_runs', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: 'unresolved_runs', anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: 'unresolved_runs' };
    }
    if (
      plan.kind === 'review_loop' &&
      !isValidGatherBroadcastForDelivery(gatherPost, caseRecord.id, {
        currentV: caseRecord.currentV ?? null,
        planDeliveryPostId: deliveryPostId ?? null,
        getPostById: (id) => getPostByIdInternal(caseRecord, id),
      })
    ) {
      transitionCaseWaiting(caseRecord, 'no_gather_broadcast', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({
          class: 'needs_ruling',
          reason: 'no_gather_broadcast',
          anchor: buildAnchor({ stage: 'review' }),
        }),
      });
      return { action: 'waiting', reason: 'no_gather_broadcast' };
    }
    if (!rawAuthor) {
      transitionCaseWaiting(caseRecord, 'writable_author_missing', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: 'writable_author_missing', anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: 'writable_author_missing' };
    }
    const requiredRuns =
      plan.kind === 'review_loop' && !plan.legacyPauseAfterRework
        ? 1 + (Array.isArray(plan.reviewers) ? plan.reviewers.length : 0)
        : 1;
    const budgetAnchor =
      plan.kind === 'review_loop' && !plan.legacyPauseAfterRework
        ? buildAnchor({
            stage: 'review',
            cycle: Math.max(0, nextCycle - 1),
            deliveryPostId: effectiveDeliveryId ?? undefined,
            broadcastPostId: gatherPost.id,
          })
        : baseAnchor;
    if (caseRecord.remainingRuns < requiredRuns) {
      transitionCaseWaiting(caseRecord, 'budget_exhausted', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: budgetAnchor }),
      });
      return { action: 'waiting', reason: 'budget_exhausted' };
    }
    const effectiveAuthor = { ...rawAuthor, purpose: 'implement', access: 'write' };
    try {
      const hasImages = Array.isArray(caseRecord.config?.imagePaths) && caseRecord.config.imagePaths.length > 0;
      await dispatcher.checkDriverForMember({
        member: effectiveAuthor,
        request: {
          supportsWorktree:
            caseRecord.config?.workspace?.mode === 'worktree' || caseRecord.config?.workspace?.mode === 'reuse',
          ...(hasImages ? { supportsImages: true } : {}),
        },
      });
    } catch (err) {
      const reason = err?.details?.reason || 'driver_unavailable';
      transitionCaseWaiting(caseRecord, reason, {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: sanitizeToken(reason, 'driver_unavailable'), anchor: baseAnchor }),
      });
      return { action: 'waiting', reason };
    }

    let workspaceInfo = null;
    try {
      workspaceInfo = await dispatcher.prepareWorkspaceBeforeReserve({
        caseRecord,
        member: effectiveAuthor,
        requireExisting: caseRecord.config?.workspace?.mode !== 'direct',
        expectedSegment: targetSegment,
      });
    } catch (err) {
      if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
        return { action: 'intercepted', reason: err?.details?.reason || 'state_changed_before_rework' };
      }
      const reason = err?.details?.reason || 'workspace_busy';
      transitionCaseWaiting(caseRecord, reason, {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: sanitizeToken(reason, 'workspace_busy'), anchor: baseAnchor }),
      });
      return { action: 'waiting', reason };
    }

    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running' || fresh.segment !== targetSegment) {
      return { action: 'intercepted', reason: 'state_changed_before_rework' };
    }
    if (getUnresolvedRunIds(fresh).length > 0) {
      transitionCaseWaiting(fresh, 'unresolved_runs', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: 'unresolved_runs', anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: 'unresolved_runs' };
    }
    if (fresh.remainingRuns < requiredRuns) {
      transitionCaseWaiting(fresh, 'budget_exhausted', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: budgetAnchor }),
      });
      return { action: 'waiting', reason: 'budget_exhausted' };
    }

    const effectiveTriggerPost = triggerPost ?? gatherPost;
    const specRes = tryMakeRunSpec({
      caseRecord: fresh,
      triggerPost: effectiveTriggerPost,
      member: effectiveAuthor,
      phase: 'rework',
      turnContext: {
        stage: 'rework',
        cycle: nextCycle,
        ...(effectiveDeliveryId ? { deliveryPostId: effectiveDeliveryId } : {}),
        broadcastPostId: gatherPost.id,
      },
      workspaceId: workspaceInfo?.workspaceId ?? null,
      inputExtra: {
        gatherPostId: gatherPost.id,
        deliveryPostId: effectiveDeliveryId,
        ...(message ? { message } : {}),
      },
    });
    if (!specRes.ok) {
      transitionCaseWaiting(fresh, specRes.reason, {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: specRes.reason, anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: specRes.reason };
    }

    const rsv = reserveRunsOrWait({
      caseRecord: fresh,
      triggerPostId: effectiveTriggerPost.id,
      expectedSegment: targetSegment,
      runs: [specRes.spec],
    });
    if (!rsv.ok) {
      return rsv.stale
        ? { action: 'intercepted', reason: rsv.err?.details?.reason || 'state_changed_before_rework' }
        : { action: 'waiting', reason: rsv.reason };
    }
    const reworkRun = rsv.reserved.runs[0];
    launchSingle(fresh, reworkRun, effectiveAuthor, effectiveTriggerPost, {
      workspaceInfo,
      deliveryPost,
      replies: gatherPost.payload?.replies ?? [],
    });
    return { action: 'launched_rework', run: reworkRun };
  }

  async function advanceOnCaseStart({ caseRecord, precheckedCapsByMemberId = null, dispatcher: dispatcherOverride = null }) {
    const d = dispatcherOverride ?? dispatcher;
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };
    const plan = compilePlan(fresh);

    if (fresh.template === 'single') {
      const m = plan.member;
      const existingRun = (fresh.runs || [])[0] ?? null;
      if (!existingRun) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `single 委托缺少预留的初始 Run（caseId=${fresh.id}）。`,
          { reason: 'single_initial_run_missing' },
        );
      }
      const triggerPost = getPostByIdInternal(fresh, existingRun.triggerPostId) ?? getLatestControlPost(fresh);
      launchSingle(fresh, existingRun, m, triggerPost, { dispatcher: d });
      return { action: 'launched', runs: [existingRun] };
    }

    if (fresh.template === 'consult') {
      const existingRuns = Array.isArray(fresh.runs) ? fresh.runs : [];
      if (existingRuns.length > 0) {
        scheduleLaunchBatch(
          existingRuns.map((r) => ({
            caseRecord: fresh,
            run: r,
            member: findCaseMember(fresh, r.memberId),
            triggerPost: getPostByIdInternal(fresh, r.triggerPostId) ?? getLatestControlPost(fresh),
            dispatcher: d,
          })),
        );
        return { action: 'launched', runs: existingRuns };
      }
      const members = plan.participants;
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: members.map((m) => m.id),
        payload: { independentReview: plan.blind, phase: 'consult', turnContext: { stage: 'consult', round: 1 } },
      };
      const specsRes = tryMakeRunSpecs(
        members.map((m) => ({
          caseRecord: fresh,
          triggerPost: solicitSpec,
          member: m,
          phase: 'consult',
          turnContext: { stage: 'consult', round: 1 },
          accessOverride: 'read',
          dispatcherOverride: d,
        })),
      );
      if (!specsRes.ok) {
        transitionCaseWaiting(fresh, specsRes.reason, {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: specsRes.reason, anchor: buildAnchor({ stage: 'consult' }) }),
        });
        return { action: 'waiting', reason: specsRes.reason };
      }
      const rsv = reserveRunsOrWait({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        expectedSegment: fresh.segment,
        runs: specsRes.specs,
      });
      if (!rsv.ok) {
        if (rsv.reason === 'budget_exhausted') return { action: 'waiting', reason: 'budget_exhausted' };
        throw rsv.err;
      }
      scheduleLaunchBatch(
        rsv.reserved.runs.map((r) => ({
          caseRecord: fresh,
          run: r,
          member: findCaseMember(fresh, r.memberId),
          triggerPost: rsv.reserved.triggerPost,
          dispatcher: d,
        })),
      );
      return { action: 'launched', runs: rsv.reserved.runs };
    }

    if (fresh.template === 'review_loop') {
      const existingRuns = Array.isArray(fresh.runs) ? fresh.runs : [];
      if (existingRuns.length > 0) {
        scheduleLaunchBatch(
          existingRuns.map((r) => {
            const rawMember = findCaseMember(fresh, r.memberId);
            const effectiveMember = r.access === 'write'
              ? { ...rawMember, purpose: r.purpose || 'implement', access: 'write' }
              : rawMember;
            return {
              caseRecord: fresh,
              run: r,
              member: effectiveMember,
              triggerPost: getPostByIdInternal(fresh, r.triggerPostId) ?? getLatestControlPost(fresh),
              dispatcher: d,
            };
          }),
        );
        return { action: 'launched', runs: existingRuns };
      }
      const author = plan.lead;
      if (!author) {
        transitionCaseWaiting(fresh, 'writable_author_missing', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: 'writable_author_missing', anchor: buildAnchor({ stage: 'implement', cycle: 0 }) }),
        });
        return { action: 'waiting', reason: 'writable_author_missing' };
      }
      if (fresh.remainingRuns < 1) {
        transitionCaseWaiting(fresh, 'budget_exhausted', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: buildAnchor({ stage: 'implement', cycle: 0 }) }),
        });
        return { action: 'waiting', reason: 'budget_exhausted' };
      }
      const effectiveAuthor = { ...author, purpose: 'implement', access: 'write' };
      if (!precheckedCapsByMemberId?.[author.id]) {
        try {
          const hasImages = Array.isArray(fresh.config?.imagePaths) && fresh.config.imagePaths.length > 0;
          await d.checkDriverForMember({
            member: effectiveAuthor,
            request: {
              supportsWorktree: fresh.config?.workspace?.mode === 'worktree',
              ...(hasImages ? { supportsImages: true } : {}),
            },
          });
        } catch (err) {
          transitionCaseWaiting(fresh, err?.details?.reason || err?.code || 'driver_unavailable', { expectedSegment: fresh.segment });
          throw err;
        }
      }
      let workspaceInfo = null;
      try {
        workspaceInfo = await d.prepareWorkspaceBeforeReserve({
          caseRecord: fresh,
          member: effectiveAuthor,
          wtRunId: `${fresh.id}-i1`,
          expectedSegment: fresh.segment,
        });
      } catch (err) {
        if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
          return {
            action: 'intercepted',
            reason: err?.details?.reason || 'state_changed_during_worktree_prepare',
            ...(err?.details?.preservedWorktreePath ? { preservedWorktreePath: err.details.preservedWorktreePath } : {}),
          };
        }
        transitionCaseWaiting(fresh, err?.details?.reason || err?.code || 'workspace_unavailable', { expectedSegment: fresh.segment });
        throw err;
      }
      const latest = store.getCase(fresh.id, { viewer: 'internal_gather' });
      if (!latest || latest.state !== 'running' || latest.segment !== fresh.segment) {
        return { action: 'intercepted' };
      }
      const ctrlPost = getLatestControlPost(latest);
      const specRes = tryMakeRunSpec({
        caseRecord: latest,
        triggerPost: ctrlPost,
        member: effectiveAuthor,
        phase: 'implement',
        turnContext: { stage: 'implement', cycle: 0, round: 1 },
        workspaceId: workspaceInfo?.workspaceId ?? null,
        dispatcherOverride: d,
      });
      if (!specRes.ok) {
        transitionCaseWaiting(latest, specRes.reason, {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: specRes.reason, anchor: buildAnchor({ stage: 'implement', cycle: 0 }) }),
        });
        return { action: 'waiting', reason: specRes.reason };
      }
      const { reserved } = reserveRunsOrWait({
        caseRecord: latest,
        triggerPostId: ctrlPost.id,
        expectedSegment: fresh.segment,
        rethrow: true,
        runs: [specRes.spec],
      });
      launchSingle(latest, reserved.runs[0], effectiveAuthor, ctrlPost, { workspaceInfo, dispatcher: d });
      return { action: 'launched', runs: reserved.runs };
    }

    if (fresh.template === 'salon') {
      const existingRuns = Array.isArray(fresh.runs) ? fresh.runs : [];
      if (existingRuns.length > 0) {
        scheduleLaunchBatch(
          existingRuns.map((r) => ({
            caseRecord: fresh,
            run: r,
            member: findCaseMember(fresh, r.memberId),
            triggerPost: getPostByIdInternal(fresh, r.triggerPostId) ?? getLatestControlPost(fresh),
            dispatcher: d,
          })),
        );
        return { action: 'launched', runs: existingRuns };
      }
      const participants = plan.participants;
      if (plan.blindFirst) {
        const solicitSpec = {
          kind: 'solicit',
          fromMember: null,
          toMembers: participants.map((m) => m.id),
          payload: { independentReview: true, phase: 'salon_blind', round: 1, turnContext: { stage: 'salon_blind', round: 1 } },
        };
        const specsRes = tryMakeRunSpecs(
          participants.map((m) => ({
            caseRecord: fresh,
            triggerPost: solicitSpec,
            member: m,
            phase: 'salon_blind',
            turnContext: { stage: 'salon_blind', round: 1 },
            accessOverride: 'read',
            dispatcherOverride: d,
          })),
        );
        if (!specsRes.ok) {
          transitionCaseWaiting(fresh, specsRes.reason, {
            expectedSegment: fresh.segment,
            exitFact: createExitFact({ class: 'fault', reason: specsRes.reason, anchor: buildAnchor({ stage: 'salon_blind' }) }),
          });
          return { action: 'waiting', reason: specsRes.reason };
        }
        const rsv = reserveRunsOrWait({
          caseRecord: fresh,
          triggerPost: solicitSpec,
          expectedSegment: fresh.segment,
          runs: specsRes.specs,
        });
        if (!rsv.ok) {
          if (rsv.reason === 'budget_exhausted') return { action: 'waiting', reason: 'budget_exhausted' };
          throw rsv.err;
        }
        scheduleLaunchBatch(
          rsv.reserved.runs.map((r) => ({
            caseRecord: fresh,
            run: r,
            member: findCaseMember(fresh, r.memberId),
            triggerPost: rsv.reserved.triggerPost,
            dispatcher: d,
          })),
        );
        return { action: 'launched', runs: rsv.reserved.runs };
      }

      const firstMember = participants[0];
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: [firstMember.id],
        payload: {
          independentReview: false,
          phase: 'salon_turn',
          round: 1,
          seatIndex: 0,
          unanimousMembers: [],
          turnContext: { stage: 'salon_turn', round: 1 },
        },
      };
      const specRes = tryMakeRunSpec({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        member: firstMember,
        phase: 'salon_turn',
        turnContext: { stage: 'salon_turn', round: 1 },
        accessOverride: 'read',
        inputExtra: { seatIndex: 0, unanimousMembers: [] },
        dispatcherOverride: d,
      });
      if (!specRes.ok) {
        transitionCaseWaiting(fresh, specRes.reason, {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: specRes.reason, anchor: buildAnchor({ stage: 'salon_turn' }) }),
        });
        return { action: 'waiting', reason: specRes.reason };
      }
      const rsv = reserveRunsOrWait({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        expectedSegment: fresh.segment,
        runs: [specRes.spec],
      });
      if (!rsv.ok) {
        if (rsv.reason === 'budget_exhausted') return { action: 'waiting', reason: 'budget_exhausted' };
        throw rsv.err;
      }
      launchSingle(fresh, rsv.reserved.runs[0], firstMember, rsv.reserved.triggerPost, { dispatcher: d });
      return { action: 'launched', runs: rsv.reserved.runs };
    }

    return { action: 'noop' };
  }

  /**
   * 推进人工 resume 后的下一步动作（消费 Store 已校验的 resumePlan；零 ?? 'continue' 垫片与零最新广播猜测）。
   */
  async function advanceOnResume({ caseRecord, resumeInput, controlPost = null, resumePlan = null }) {
    let fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };
    const effectivePlan = resumePlan ?? controlPost?.payload?.resumePlan ?? null;
    if (Array.isArray(fresh.unresolvedRunIds) && fresh.unresolvedRunIds.length > 0) {
      transitionCaseWaiting(fresh, 'unresolved_runs', {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({
          class: 'fault',
          reason: 'unresolved_runs',
          anchor: buildAnchor({ stage: effectivePlan?.stage ?? (fresh.template === 'single' ? 'single' : 'review') }),
        }),
      });
      return { action: 'waiting', reason: 'unresolved_runs' };
    }
    if (!effectivePlan) {
      transitionCaseWaiting(fresh, 'resume_plan_missing', { expectedSegment: fresh.segment });
      return { action: 'waiting', reason: 'resume_plan_missing' };
    }
    const effectiveNext = effectivePlan.next;
    const plan = compilePlan(fresh);

    const effectiveControlPost = controlPost ?? getLatestControlPost(fresh);
    // 恢复时显式结算暂停期间答齐/失联的 return_holds_json
    const holdOutcome = settlePendingReturnHoldsOnResume({
      fresh,
      next: effectiveNext,
      resumeInput,
      controlPost: effectiveControlPost,
    });
    if (holdOutcome?.action === 'launched_ask_return') {
      if (Array.isArray(holdOutcome.launchItems) && holdOutcome.launchItems.length > 0) {
        scheduleLaunchBatch(holdOutcome.launchItems);
      }
      return holdOutcome;
    }
    if (holdOutcome?.action === 'waiting') {
      return holdOutcome;
    }
    if (holdOutcome?.action === 'stale') {
      return { action: 'noop' };
    }
    fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };
    const kind = effectivePlan.kind;

    if (kind === 'publish') {
      if (!fresh.currentQ) {
        transitionCaseWaiting(fresh, 'no_pending_solicit', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'no_pending_solicit' };
      }
      const qPost = getPostByIdInternal(fresh, fresh.currentQ);
      if (!qPost) {
        transitionCaseWaiting(fresh, 'no_pending_solicit', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'no_pending_solicit' };
      }
      const existing = getExistingGatherBroadcast(fresh, qPost.id);
      if (existing) {
        transitionCaseWaiting(fresh, 'already_published', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({
            class: 'needs_ruling',
            reason: 'already_published',
            anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id, broadcastPostId: existing.id }),
          }),
        });
        return { action: 'waiting', reason: 'already_published', broadcastPost: existing };
      }
      const gather = evaluateGatherStatus(fresh, qPost, store);
      if (!gather.allRepliesPresent) {
        transitionCaseWaiting(fresh, 'replies_incomplete', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({
            class: 'fault',
            reason: 'replies_incomplete',
            anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id }),
          }),
        });
        return { action: 'waiting', reason: 'replies_incomplete' };
      }
      const bcRes = store.publishBroadcast({
        caseId: fresh.id,
        segment: fresh.segment,
        refPostId: qPost.id,
        fromMember: null,
        toMembers: fresh.members.map((m) => m.id),
        payload: {
          kind: 'gather',
          solicitPostId: qPost.id,
          deliveryPostId: qPost.payload?.deliveryPostId ?? fresh.currentV ?? null,
          independentReview: qPost.payload?.independentReview === true,
          replyPostIds: gather.replies.map((p) => p.id),
          replies: buildGatherRepliesSnapshot(gather.replies),
        },
      });
      transitionCaseWaiting(fresh, 'published', {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({
          class: 'needs_ruling',
          reason: 'published',
          anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id, broadcastPostId: bcRes.post.id }),
        }),
      });
      return { action: 'published', broadcastPost: bcRes.post };
    }

    if (kind === 'rework') {
      // 严禁“取任意最新 broadcast”：仅认显式 anchor.broadcastPostId 或当前 currentQ 对应的真实齐卷广播，且须与目标交付版本对齐
      const anchorBcId = Number.isSafeInteger(effectivePlan.broadcastPostId) ? effectivePlan.broadcastPostId : null;
      const gatherPost =
        (anchorBcId !== null ? getPostByIdInternal(fresh, anchorBcId) : null) ??
        (fresh.currentQ ? getExistingGatherBroadcast(fresh, fresh.currentQ) : null) ??
        null;
      const validGather =
        fresh.template === 'review_loop'
          ? isValidGatherBroadcastForDelivery(gatherPost, fresh.id, {
              currentV: fresh.currentV ?? null,
              planDeliveryPostId: effectivePlan.deliveryPostId ?? null,
              getPostById: (id) => getPostByIdInternal(fresh, id),
            })
          : Boolean(
              gatherPost &&
              gatherPost.caseId === fresh.id &&
              gatherPost.kind === 'broadcast' &&
              gatherPost.payload?.kind !== 'ask_gather',
            );
      if (!validGather) {
        transitionCaseWaiting(fresh, 'no_gather_broadcast', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({
            class: 'needs_ruling',
            reason: 'no_gather_broadcast',
            anchor: buildAnchor({ stage: fresh.template === 'review_loop' ? 'review' : 'rework' }),
          }),
        });
        return { action: 'waiting', reason: 'no_gather_broadcast' };
      }
      return launchReworkI2({
        caseRecord: fresh,
        gatherPost,
        triggerPost: effectiveControlPost,
        deliveryPostId: effectivePlan.deliveryPostId ?? fresh.currentV ?? gatherPost.payload?.deliveryPostId ?? null,
        message: resumeInput?.message ?? null,
        segment: fresh.segment,
      });
    }

    if (kind === 'review') {
      const effectiveDeliveryId = effectivePlan.deliveryPostId ?? fresh.currentV ?? null;
      if (fresh.template === 'review_loop') {
        const targetDelivPost = Number.isSafeInteger(effectiveDeliveryId)
          ? getPostByIdInternal(fresh, effectiveDeliveryId)
          : null;
        if (!isValidDeliveryPost(targetDelivPost)) {
          transitionCaseWaiting(fresh, 'delivery_missing', {
            expectedSegment: fresh.segment,
            exitFact: createExitFact({
              class: 'needs_ruling',
              reason: 'delivery_missing',
              anchor: buildAnchor({ stage: 'implement' }),
            }),
          });
          return { action: 'waiting', reason: 'delivery_missing' };
        }
      }
      let latestFailedBlindSolicit = null;
      if (fresh.blindReviewPending) {
        const blindSolicits = store.posts
          .listPostsByCaseAndKind(fresh.id, 'solicit', { viewer: 'internal_gather' })
          .filter((p) => p?.payload?.independentReview === true);
        for (const q of blindSolicits) {
          if (
            !getExistingGatherBroadcast(fresh, q.id) &&
            (effectiveDeliveryId === null || q.payload?.deliveryPostId === effectiveDeliveryId)
          ) {
            latestFailedBlindSolicit = q;
          }
        }
      }
      const reviewPhase =
        fresh.template === 'salon'
          ? 'salon_blind'
          : (fresh.template === 'consult' ? 'consult' : 'review');
      const retryMembersFromFailedQ = Array.isArray(latestFailedBlindSolicit?.toMembers)
        ? latestFailedBlindSolicit.toMembers.map((id) => findCaseMember(fresh, id)).filter(Boolean)
        : [];
      const reviewers = retryMembersFromFailedQ.length > 0
        ? retryMembersFromFailedQ
        : (plan.kind === 'review_loop'
            ? [...plan.reviewers]
            : (plan.participants ? [...plan.participants] : [...fresh.members]));
      const curCycle = Number.isSafeInteger(effectivePlan.cycle) && effectivePlan.cycle >= 0
        ? effectivePlan.cycle
        : maxExistingReworkCycle(fresh);
      const revAnchor = buildAnchor({
        stage: reviewPhase,
        cycle: fresh.template === 'review_loop' ? curCycle : undefined,
        deliveryPostId: effectiveDeliveryId ?? undefined,
      });
      if (reviewers.length === 0) {
        transitionCaseWaiting(fresh, 'reviewers_missing', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: 'reviewers_missing', anchor: revAnchor }),
        });
        return { action: 'waiting', reason: 'reviewers_missing' };
      }
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: reviewers.map((m) => m.id),
        refPostId: effectiveDeliveryId,
        payload: {
          independentReview: true,
          explicitReviewRetry: true,
          phase: reviewPhase,
          deliveryPostId: effectiveDeliveryId,
          turnContext: {
            stage: reviewPhase,
            ...(fresh.template === 'review_loop' ? { cycle: curCycle } : {}),
            ...(effectiveDeliveryId ? { deliveryPostId: effectiveDeliveryId } : {}),
          },
          ...(resumeInput?.message ? { message: resumeInput.message } : {}),
        },
      };
      const specsRes = tryMakeRunSpecs(
        reviewers.map((m) => ({
          caseRecord: fresh,
          triggerPost: solicitSpec,
          member: m,
          phase: reviewPhase,
          turnContext: {
            stage: reviewPhase,
            ...(fresh.template === 'review_loop' ? { cycle: curCycle } : {}),
            ...(effectiveDeliveryId ? { deliveryPostId: effectiveDeliveryId } : {}),
          },
          accessOverride: 'read',
          purposeOverride: fresh.template === 'review_loop' ? 'review' : m.purpose,
        })),
      );
      if (!specsRes.ok) {
        transitionCaseWaiting(fresh, specsRes.reason, {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: specsRes.reason, anchor: revAnchor }),
        });
        return { action: 'waiting', reason: specsRes.reason };
      }
      const rsv = reserveRunsOrWait({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        expectedSegment: fresh.segment,
        runs: specsRes.specs,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: revAnchor }),
      });
      if (!rsv.ok) {
        return { action: 'waiting', reason: rsv.reason };
      }
      const deliveryPost = effectiveDeliveryId ? getPostByIdInternal(fresh, effectiveDeliveryId) : null;
      scheduleLaunchBatch(
        rsv.reserved.runs.map((r) => ({
          caseRecord: fresh,
          run: r,
          member: findCaseMember(fresh, r.memberId),
          triggerPost: rsv.reserved.triggerPost,
          deliveryPost,
        })),
      );
      return { action: 'launched_review', runs: rsv.reserved.runs };
    }

    // answer_human / retry / salon_next_turn / continue：若存在未齐卷且未公开的真实盲审/齐卷 currentQ，收齐则自动公开，盲审未齐卷则保护原 Q
    if (kind !== 'answer_human' && fresh.currentQ) {
      const qPost = getPostByIdInternal(fresh, fresh.currentQ);
      const qPhase = qPost?.payload?.phase ?? null;
      const isGatherableSolicit =
        Boolean(qPost) &&
        qPost.kind === 'solicit' &&
        (qPhase === 'review' ||
          qPhase === 'consult' ||
          qPhase === 'salon_blind' ||
          (fresh.template === 'consult' && qPhase === 'continue'));
      if (isGatherableSolicit && !getExistingGatherBroadcast(fresh, qPost.id)) {
        const gather = evaluateGatherStatus(fresh, qPost, store);
        if (gather.allRepliesPresent) {
          const planned = planGatherDirective({ caseRecord: fresh, plan, solicitPost: qPost });
          if (planned.directive?.broadcast) {
            const bcRes = store.publishBroadcast({
              caseId: fresh.id,
              segment: fresh.segment,
              ...planned.directive.broadcast,
            });
            if (planned.directive.reserve) {
              const bcId = bcRes.post.id;
              const replaceBc = (v) => (v === '$broadcast' ? bcId : v);
              let triggerPost = planned.directive.reserve.triggerPost ?? null;
              if (triggerPost) {
                const tpPayload = isPlainObject(triggerPost.payload) ? { ...triggerPost.payload } : {};
                if (tpPayload.gatherPostId === '$broadcast') tpPayload.gatherPostId = bcId;
                if (isPlainObject(tpPayload.turnContext) && tpPayload.turnContext.broadcastPostId === '$broadcast') {
                  tpPayload.turnContext = { ...tpPayload.turnContext, broadcastPostId: bcId };
                }
                triggerPost = { ...triggerPost, refPostId: replaceBc(triggerPost.refPostId ?? null), payload: tpPayload };
              }
              const runs = (planned.directive.reserve.runs ?? []).map((spec) => {
                const nextInput = { ...(spec.input || {}) };
                if (nextInput.gatherPostId === '$broadcast') nextInput.gatherPostId = bcId;
                if (isPlainObject(nextInput.turnContext) && nextInput.turnContext.broadcastPostId === '$broadcast') {
                  nextInput.turnContext = { ...nextInput.turnContext, broadcastPostId: bcId };
                }
                return { ...spec, input: nextInput };
              });
              const rsv = reserveRunsOrWait({
                caseRecord: fresh,
                triggerPostId: triggerPost ? null : bcId,
                triggerPost,
                expectedSegment: fresh.segment,
                runs,
              });
              if (rsv.ok) {
                scheduleLaunchBatch(
                  materializeLaunchItems({
                    caseRecord: fresh,
                    advanceResult: {
                      reservedRuns: rsv.reserved.runs,
                      triggerPost: rsv.reserved.triggerPost ?? bcRes.post,
                      broadcastPost: bcRes.post,
                    },
                    launchMeta: planned.launchMeta,
                  }),
                );
              }
            } else if (planned.directive.transition?.state === 'waiting') {
              const rawFact = planned.directive.transition.exitFact;
              const patchedFact = rawFact && rawFact.anchor?.broadcastPostId === undefined
                ? createExitFact({ ...rawFact, anchor: { ...rawFact.anchor, broadcastPostId: bcRes.post.id } })
                : rawFact;
              transitionCaseWaiting(fresh, planned.directive.transition.reason, {
                expectedSegment: fresh.segment,
                exitFact: patchedFact,
              });
            }
            return { action: 'gathered', broadcastPost: bcRes.post };
          }
        }
        if (qPost.payload?.independentReview === true && kind !== 'retry') {
          transitionCaseWaiting(fresh, 'blind_review_pending', {
            expectedSegment: fresh.segment,
            exitFact: createExitFact({
              class: 'needs_ruling',
              reason: 'blind_review_pending',
              anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id }),
            }),
          });
          return { action: 'waiting', reason: 'blind_review_pending', pendingSolicitId: qPost.id };
        }
      }
    }

    // 解析目标成员、阶段、逻辑周期与上下文
    let targetMembers = [];
    if (Array.isArray(resumeInput?.targetMembers) && resumeInput.targetMembers.length > 0) {
      targetMembers = resumeInput.targetMembers.map((id) => findCaseMember(fresh, id)).filter(Boolean);
    } else if (Array.isArray(effectivePlan.targetMembers) && effectivePlan.targetMembers.length > 0) {
      targetMembers = effectivePlan.targetMembers.map((id) => findCaseMember(fresh, id)).filter(Boolean);
    }

    const latestBc = getLatestBroadcastPost(fresh);
    const sourceRun = effectivePlan.sourceRunId
      ? (fresh.runs || []).find((r) => r.id === effectivePlan.sourceRunId) ?? null
      : null;

    let targetStage = effectivePlan.stage;
    let targetCycle = effectivePlan.cycle;
    let targetRound = sourceRun?.input?.turnContext?.round ?? undefined;
    let targetBcId = effectivePlan.broadcastPostId ?? sourceRun?.input?.turnContext?.broadcastPostId ?? latestBc?.id ?? undefined;
    let targetDelivId = effectivePlan.deliveryPostId ?? sourceRun?.input?.turnContext?.deliveryPostId ?? fresh.currentV ?? undefined;

    if ((kind === 'retry' || (kind === 'continue' && effectivePlan.autoDerived === true && plan.kind === 'review_loop')) && sourceRun) {
      const isSourceAskReply =
        sourceRun.input?.phase === 'ask_reply' || sourceRun.input?.turnContext?.via === 'ask_reply';
      const srcTc = sourceRun.input?.turnContext ?? null;
      const srcStageMatches = !srcTc || srcTc.stage === effectivePlan.stage;
      if (kind === 'retry' && isSourceAskReply && (targetStage === 'implement' || targetStage === 'rework')) {
        // 顾问 ask_reply 失败后恢复绝不把只读顾问派成 implement/rework，回退给原提问写者并继承锚点
        const askPost = sourceRun.triggerPostId ? getPostByIdInternal(fresh, sourceRun.triggerPostId) : null;
        if (targetMembers.length === 0 && askPost?.fromMember) {
          const origAsker = findCaseMember(fresh, askPost.fromMember);
          if (origAsker) targetMembers = [origAsker];
        }
        if (askPost?.payload?.returnDeliveryPostId) targetDelivId = askPost.payload.returnDeliveryPostId;
        if (askPost?.payload?.returnGatherPostId) targetBcId = askPost.payload.returnGatherPostId;
        if (targetCycle === undefined && Number.isSafeInteger(askPost?.payload?.turnContext?.cycle)) {
          targetCycle = askPost.payload.turnContext.cycle;
        }
      } else if (srcStageMatches) {
        if (targetMembers.length === 0) {
          const srcMember = findCaseMember(fresh, sourceRun.memberId);
          if (srcMember) targetMembers = [srcMember];
        }
        if (srcTc) {
          if (targetCycle === undefined) targetCycle = srcTc.cycle;
          targetRound = srcTc.round;
          if (!Number.isSafeInteger(effectivePlan.broadcastPostId)) {
            targetBcId = srcTc.broadcastPostId ?? targetBcId;
          }
          if (!Number.isSafeInteger(effectivePlan.deliveryPostId)) {
            targetDelivId = srcTc.deliveryPostId ?? targetDelivId;
          }
        }
      }
    }

    if (kind === 'answer_human' && targetMembers.length === 1) {
      const askerRuns = (fresh.runs || []).filter((r) => r.memberId === targetMembers[0].id);
      const lastAskerRun = askerRuns.at(-1) ?? null;
      const lastTc = lastAskerRun?.input?.turnContext ?? null;
      if (lastTc && (!lastTc.stage || lastTc.stage === effectivePlan.stage)) {
        if (targetCycle === undefined) targetCycle = lastTc.cycle;
        if (targetRound === undefined) targetRound = lastTc.round;
        const delivCompatible =
          !lastTc.deliveryPostId || !targetDelivId || lastTc.deliveryPostId === targetDelivId;
        if (!Number.isSafeInteger(effectivePlan.broadcastPostId) && lastTc.broadcastPostId && delivCompatible) {
          targetBcId = lastTc.broadcastPostId;
        }
        if (!Number.isSafeInteger(effectivePlan.deliveryPostId) && lastTc.deliveryPostId && delivCompatible) {
          targetDelivId = lastTc.deliveryPostId;
        }
      }
    }

    if (targetMembers.length === 0) {
      if (plan.kind === 'review_loop') {
        if (targetStage === 'review') {
          targetMembers = [...plan.reviewers];
        } else if (targetStage === 'rework') {
          const delivForOwner = Number.isSafeInteger(targetDelivId)
            ? getPostByIdInternal(fresh, targetDelivId)
            : null;
          const reworkOwner = resolveReworkProducer(fresh, plan, delivForOwner);
          targetMembers = reworkOwner ? [reworkOwner] : (plan.lead ? [plan.lead] : []);
        } else {
          targetMembers = plan.lead ? [plan.lead] : [];
        }
      } else if (plan.kind === 'salon') {
        const lastTurnRun = [...(fresh.runs || [])]
          .reverse()
          .find((r) => (r.input?.turnContext?.stage === 'salon_turn' || r.input?.phase === 'salon_turn') && r.input?.phase !== 'ask_reply');
        const participants = plan.participants;
        const lastIdx = lastTurnRun
          ? (Number.isSafeInteger(lastTurnRun.input?.seatIndex)
              ? lastTurnRun.input.seatIndex
              : participants.findIndex((m) => m.id === lastTurnRun.memberId))
          : -1;
        targetMembers = [participants[(lastIdx + 1) % participants.length]];
        targetStage = 'salon_turn';
        const prevRound = Number(lastTurnRun?.input?.turnContext?.round ?? 1);
        targetRound = lastTurnRun
          ? (lastIdx >= 0 && lastIdx + 1 >= participants.length ? prevRound + 1 : Math.max(prevRound, 1))
          : (plan.blindFirst ? 2 : 1);
      } else if (plan.kind === 'consult') {
        targetMembers = [plan.participants[0]];
      } else if (plan.kind === 'single') {
        targetMembers = [plan.member];
      }
    }

    if (targetMembers.length === 0) {
      transitionCaseWaiting(fresh, 'target_member_missing', { expectedSegment: fresh.segment });
      return { action: 'waiting', reason: 'target_member_missing' };
    }

    // review_loop answer_human / retry / 补额恢复若回到 rework/implement 写阶段，必须严格遵循 effectivePlan.writesWorkspace 与源 Run 生效权限，严禁越权派出写 Run
    const sourceRunForbidsWrite =
      Boolean(sourceRun) &&
      (kind === 'retry' || (kind === 'continue' && effectivePlan.autoDerived === true)) &&
      sourceRun.access === 'read' &&
      !(kind === 'retry' && (sourceRun.input?.phase === 'ask_reply' || sourceRun.input?.turnContext?.via === 'ask_reply'));
    const isWritableTarget = targetMembers.length === 1 && isWritableMember(targetMembers[0]);
    const isWriteResume =
      fresh.template === 'review_loop' &&
      (targetStage === 'implement' || targetStage === 'rework') &&
      isWritableTarget &&
      effectivePlan.writesWorkspace === true &&
      !sourceRunForbidsWrite;

    // review_loop 写返工重试必须绑定与当前有效交付对齐的真实齐卷广播，禁止无广播或跨版广播直接启动写者返工
    if (fresh.template === 'review_loop' && targetStage === 'rework' && isWriteResume) {
      const boundBc = Number.isSafeInteger(targetBcId) ? getPostByIdInternal(fresh, targetBcId) : null;
      const validBoundBc = isValidGatherBroadcastForDelivery(boundBc, fresh.id, {
        currentV: fresh.currentV ?? null,
        planDeliveryPostId: effectivePlan.deliveryPostId ?? targetDelivId ?? null,
        getPostById: (id) => getPostByIdInternal(fresh, id),
      });
      if (!validBoundBc) {
        transitionCaseWaiting(fresh, 'no_gather_broadcast', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({
            class: 'needs_ruling',
            reason: 'no_gather_broadcast',
            anchor: buildAnchor({ stage: 'review' }),
          }),
        });
        return { action: 'waiting', reason: 'no_gather_broadcast' };
      }
    }

    // 配对预算守恒：新协议 review_loop 任何写返工恢复路径均须保留至少 reviewers.length 次复审预算，严禁消耗最后一次额度
    if (
      fresh.template === 'review_loop' &&
      targetStage === 'rework' &&
      isWriteResume &&
      plan.kind === 'review_loop' &&
      !plan.legacyPauseAfterRework
    ) {
      const requiredRuns = targetMembers.length + (Array.isArray(plan.reviewers) ? plan.reviewers.length : 0);
      if (fresh.remainingRuns < requiredRuns) {
        transitionCaseWaiting(fresh, 'budget_exhausted', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({
            class: 'needs_ruling',
            reason: 'budget_exhausted',
            anchor: buildAnchor({
              stage: 'rework',
              cycle: targetCycle,
              deliveryPostId: targetDelivId,
              broadcastPostId: targetBcId,
            }),
          }),
        });
        return { action: 'waiting', reason: 'budget_exhausted' };
      }
    }

    let workspaceInfo = null;
    if (isWriteResume && fresh.config?.workspace?.mode !== 'direct') {
      const hasExistingWt = fresh.config?.workspace?.mode === 'reuse' || findOwnedWorktree(fresh) !== null;
      try {
        workspaceInfo = await dispatcher.prepareWorkspaceBeforeReserve({
          caseRecord: fresh,
          member: { ...targetMembers[0], purpose: 'implement', access: 'write' },
          requireExisting: hasExistingWt,
          expectedSegment: fresh.segment,
        });
      } catch (err) {
        if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
          return { action: 'intercepted', reason: err?.details?.reason || 'state_changed_before_resume' };
        }
        const reason = err?.details?.reason || 'workspace_busy';
        transitionCaseWaiting(fresh, reason, {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: sanitizeToken(reason, 'workspace_busy'), anchor: buildAnchor({ stage: targetStage, cycle: targetCycle }) }),
        });
        return { action: 'waiting', reason };
      }
    }

    const phase = fresh.template === 'salon'
      ? 'salon_turn'
      : (targetStage === 'rework' && isWriteResume
          ? 'rework'
          : (targetStage === 'implement' && isWriteResume ? 'implement' : 'continue'));
    const salonSeatIdx = fresh.template === 'salon' && plan.kind === 'salon'
      ? Math.max(0, plan.participants.findIndex((m) => m.id === targetMembers[0].id))
      : null;
    const salonRoundForCarry = Number.isSafeInteger(targetRound) && targetRound >= 1
      ? targetRound
      : (plan.kind === 'salon' && plan.blindFirst ? 2 : 1);
    const carryUnanimousMembers = salonSeatIdx !== null
      ? computeSalonRoundUnanimousMembers(fresh, plan, salonRoundForCarry, store)
      : [];
    const isBlindRetry =
      kind === 'retry' &&
      fresh.currentQ &&
      getPostByIdInternal(fresh, fresh.currentQ)?.payload?.independentReview === true &&
      !getExistingGatherBroadcast(fresh, fresh.currentQ);
    if (isBlindRetry && !isWriteResume) {
      transitionCaseWaiting(fresh, 'blind_review_pending', {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({
          class: 'needs_ruling',
          reason: 'blind_review_pending',
          anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: fresh.currentQ }),
        }),
      });
      return { action: 'waiting', reason: 'blind_review_pending', pendingSolicitId: fresh.currentQ };
    }

    // 异步重挂返回后再复核一次未释放占位与返工配对预算
    if (workspaceInfo !== null) {
      const recheck = store.getCase(fresh.id, { viewer: 'internal_gather' });
      if (!recheck || recheck.state !== 'running' || recheck.segment !== fresh.segment) {
        return { action: 'intercepted', reason: 'state_changed_before_resume' };
      }
      if (getUnresolvedRunIds(recheck).length > 0) {
        transitionCaseWaiting(recheck, 'unresolved_runs', {
          expectedSegment: recheck.segment,
          exitFact: createExitFact({ class: 'fault', reason: 'unresolved_runs', anchor: buildAnchor({ stage: targetStage, cycle: targetCycle }) }),
        });
        return { action: 'waiting', reason: 'unresolved_runs' };
      }
      if (
        recheck.template === 'review_loop' &&
        targetStage === 'rework' &&
        isWriteResume &&
        plan.kind === 'review_loop' &&
        !plan.legacyPauseAfterRework
      ) {
        const requiredRuns = targetMembers.length + (Array.isArray(plan.reviewers) ? plan.reviewers.length : 0);
        if (recheck.remainingRuns < requiredRuns) {
          transitionCaseWaiting(recheck, 'budget_exhausted', {
            expectedSegment: recheck.segment,
            exitFact: createExitFact({
              class: 'needs_ruling',
              reason: 'budget_exhausted',
              anchor: buildAnchor({
                stage: 'rework',
                cycle: targetCycle,
                deliveryPostId: targetDelivId,
                broadcastPostId: targetBcId,
              }),
            }),
          });
          return { action: 'waiting', reason: 'budget_exhausted' };
        }
      }
      fresh = recheck;
    }

    const solicitSpec = {
      kind: 'solicit',
      fromMember: null,
      toMembers: targetMembers.map((m) => m.id),
      refPostId: targetBcId ?? latestBc?.id ?? null,
      payload: {
        independentReview: false,
        phase,
        ...(targetRound !== undefined ? { round: targetRound } : {}),
        ...(salonSeatIdx !== null ? { seatIndex: salonSeatIdx, unanimousMembers: carryUnanimousMembers } : {}),
        ...(targetBcId ? { gatherPostId: targetBcId } : {}),
        ...(resumeInput?.message ? { message: resumeInput.message } : {}),
      },
    };
    const nextTc = sanitizeOptionalTurnContext({
      stage: targetStage,
      ...(targetCycle !== undefined ? { cycle: targetCycle } : {}),
      ...(targetRound !== undefined ? { round: targetRound } : {}),
      ...(targetDelivId ? { deliveryPostId: targetDelivId } : {}),
      ...(targetBcId ? { broadcastPostId: targetBcId } : {}),
    });
    const useDirectControlTrigger = isWriteResume && Boolean(effectiveControlPost);
    const effectiveTriggerPost = useDirectControlTrigger ? effectiveControlPost : solicitSpec;
    const forceReadOnly = !isWriteResume;
    const specsRes = tryMakeRunSpecs(
      targetMembers.map((m) => ({
        caseRecord: fresh,
        triggerPost: effectiveTriggerPost,
        member: m,
        phase,
        turnContext: nextTc,
        workspaceId: isWriteResume ? (workspaceInfo?.workspaceId ?? findOwnedWorktree(fresh)?.id ?? null) : null,
        ...(forceReadOnly
          ? {
              accessOverride: 'read',
              purposeOverride: m.purpose === 'implement' ? 'research' : m.purpose,
            }
          : (isWriteResume ? { accessOverride: 'write', purposeOverride: 'implement' } : {})),
        inputExtra: {
          ...(targetBcId ? { gatherPostId: targetBcId } : {}),
          ...(targetDelivId ? { deliveryPostId: targetDelivId } : {}),
          ...(salonSeatIdx !== null ? { seatIndex: salonSeatIdx, unanimousMembers: carryUnanimousMembers } : {}),
          ...(resumeInput?.message ? { message: resumeInput.message } : {}),
        },
      })),
    );
    const resumeFailAnchor = buildAnchor({
      stage: targetStage,
      cycle: targetCycle,
      sourceRunId: sourceRun?.id ?? undefined,
      deliveryPostId: targetDelivId,
      broadcastPostId: targetBcId,
    });
    if (!specsRes.ok) {
      transitionCaseWaiting(fresh, specsRes.reason, {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({ class: 'fault', reason: specsRes.reason, anchor: resumeFailAnchor }),
      });
      return { action: 'waiting', reason: specsRes.reason };
    }
    const rsv = reserveRunsOrWait({
      caseRecord: fresh,
      ...(useDirectControlTrigger ? { triggerPostId: effectiveControlPost.id } : { triggerPost: solicitSpec }),
      expectedSegment: fresh.segment,
      runs: specsRes.specs,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: resumeFailAnchor }),
    });
    if (!rsv.ok) {
      return { action: 'waiting', reason: rsv.reason };
    }
    const deliveryPost = targetDelivId ? getPostByIdInternal(fresh, targetDelivId) : null;
    const contextBc = targetBcId ? getPostByIdInternal(fresh, targetBcId) : latestBc;
    scheduleLaunchBatch(
      rsv.reserved.runs.map((r) => ({
        caseRecord: fresh,
        run: r,
        member: findCaseMember(fresh, r.memberId),
        triggerPost: rsv.reserved.triggerPost ?? effectiveControlPost,
        ...(isWriteResume && workspaceInfo ? { workspaceInfo } : {}),
        ...(deliveryPost ? { deliveryPost } : {}),
        replies: fresh.template === 'salon'
          ? collectPublishedSalonReplies(fresh, { latestBc: contextBc })
          : (contextBc?.payload?.replies ?? []),
      })),
    );
    return { action: 'continued', runs: rsv.reserved.runs };
  }

  async function executePendingHandover({ caseRecord, run, evaluation, triggerPost = null }) {
    const originTc = resolveOriginTurnContext(caseRecord, run, triggerPost);
    const hoAnchor = buildAnchor({ stage: originTc.stage, cycle: originTc.cycle, sourceRunId: run.id });
    if (typeof isRunStopping === 'function' && isRunStopping(run.id)) {
      transitionCaseWaiting(caseRecord, 'stopped_during_handover', {
        expectedSegment: run.segment,
        exitFact: createExitFact({ class: 'interrupted', reason: 'stopped_during_handover', anchor: hoAnchor }),
      });
      return { action: 'waiting', reason: 'stopped_during_handover' };
    }
    let res;
    try {
      res = await reserveEndTurnHandover({
        store,
        dispatcher,
        caseRecord,
        run,
        evaluation,
        instanceId: getInstanceId(),
        isStopping: isRunStopping,
        triggerPost,
      });
    } catch (err) {
      const reason = sanitizeToken(err?.details?.reason || err?.code, 'handover_failed');
      transitionCaseWaiting(caseRecord, reason, {
        expectedSegment: run.segment,
        exitFact: createExitFact({ class: 'fault', reason, anchor: hoAnchor }),
      });
      return { action: 'waiting', reason };
    }
    if (!res.ok) {
      const reason = sanitizeToken(res.code, 'handover_rejected');
      const exitClass = reason === 'stopped_during_handover'
        ? 'interrupted'
        : (reason === 'unresolved_runs' || reason === 'worker_preset_missing' || reason === 'member_not_found' || reason === 'workspace_busy'
            ? 'fault'
            : 'needs_ruling');
      transitionCaseWaiting(caseRecord, reason, {
        expectedSegment: run.segment,
        exitFact: createExitFact({ class: exitClass, reason, anchor: hoAnchor }),
      });
      return { action: 'waiting', reason };
    }
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    const targetRun = res.runs[0];
    const rawTargetMember = findCaseMember(fresh, targetRun.memberId);
    const targetMember = rawTargetMember
      ? { ...rawTargetMember, access: targetRun.access, purpose: targetRun.purpose }
      : null;
    const deliveryPost = targetRun.input?.deliveryPostId
      ? getPostByIdInternal(fresh, targetRun.input.deliveryPostId)
      : null;
    const gatherPost = targetRun.input?.gatherPostId
      ? getPostByIdInternal(fresh, targetRun.input.gatherPostId)
      : null;
    launchSingle(fresh, targetRun, targetMember, res.handoverPost, {
      workspaceInfo: res.workspaceInfo,
      ...(deliveryPost ? { deliveryPost } : {}),
      ...(Array.isArray(gatherPost?.payload?.replies) ? { replies: gatherPost.payload.replies } : {}),
    });
    return { action: 'launched_handover', handoverPost: res.handoverPost, run: targetRun };
  }

  return {
    advanceOnCaseStart,
    advanceOnResume,
    planAdvanceAfterRunSettled,
    advanceAfterRunSettledSync,
    materializeLaunchItems,
    executePendingHandover,
  };
}
