// Case 齐卷状态评估与回复快照纯辅助子模块（Sidecar 层）：单向无环、零 store/adapters/mcp/ui 导入。
import { extractTextPreview } from '../shared/contract.mjs';
import { isActiveRunStatus, isPlainObject } from '../shared/primitives.mjs';
import { computeNextSalonRoundAfterBlind } from '../shared/protocol.mjs';

export function buildGatherRepliesSnapshot(replyPosts) {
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

export function collectAskHumanRefs(replies) {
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

function isActiveForCurrentGather(caseRecord, run) {
  if (!run || !isActiveRunStatus(run.status) || run.input?.inline === true) return false;
  if (
    Number.isSafeInteger(caseRecord?.segment) &&
    Number.isSafeInteger(run.segment) &&
    run.segment !== caseRecord.segment
  ) {
    return false;
  }
  return true;
}

function isHandoverPendingForCurrentGather(caseRecord, run, isHandoverPending) {
  if (typeof isHandoverPending !== 'function' || !run?.id) return false;
  if (
    Number.isSafeInteger(caseRecord?.segment) &&
    Number.isSafeInteger(run.segment) &&
    run.segment !== caseRecord.segment
  ) {
    return false;
  }
  if (isPlainObject(run.result?.peerActionFailure)) return false;
  return isHandoverPending(run.id) === true;
}

/**
 * 追踪 consult 席位的回合末 ask_peer/handover 续接答卷；
 * 单次建立按 kind/sourceRunId/triggerPostId 的局部索引缓存，避免事务内循环重复扫描全表 posts。
 */
export function resolveConsultFinalReplyForMember({
  caseRecord,
  initialReply,
  store,
  runs,
  isHandoverPending = null,
}) {
  const runsByTrigger = new Map();
  const runsById = new Map();
  for (const r of runs) {
    if (!r) continue;
    if (r.id) runsById.set(r.id, r);
    if (r.triggerPostId === null || r.triggerPostId === undefined) continue;
    let list = runsByTrigger.get(r.triggerPostId);
    if (!list) {
      list = [];
      runsByTrigger.set(r.triggerPostId, list);
    }
    list.push(r);
  }
  const cache = {
    askBySourceRun: null,
    handoverBySourceRun: null,
    deliveryBySourceRun: null,
    repliesByRef: new Map(),
  };
  const indexBySource = (kind, predicate = null) => {
    const map = new Map();
    for (const p of store.posts.listPostsByCaseAndKind(caseRecord.id, kind, { viewer: 'internal_gather' })) {
      if (!p?.sourceRunId) continue;
      if (predicate && !predicate(p)) continue;
      if (!map.has(p.sourceRunId)) map.set(p.sourceRunId, p);
    }
    return map;
  };
  const findNextPost = (refPostId, runId) => {
    let replies = cache.repliesByRef.get(refPostId);
    if (!replies) {
      replies = store.posts.listRepliesForSolicit(refPostId, { viewer: 'internal_gather' });
      cache.repliesByRef.set(refPostId, replies);
    }
    const nextReply = replies.find((p) => p.sourceRunId === runId) ?? null;
    if (nextReply) return nextReply;
    if (!cache.deliveryBySourceRun) {
      cache.deliveryBySourceRun = indexBySource('delivery');
    }
    return cache.deliveryBySourceRun.get(runId) ?? null;
  };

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

    const readSeatPeerFailure = () => {
      const peerFailure = runsById.get(srcRunId)?.result?.peerActionFailure ?? null;
      if (!isPlainObject(peerFailure)) return null;
      return {
        status: 'action_failed',
        post: currentPost,
        failure: { ...peerFailure, sourceRunId: srcRunId, memberId: currentPost.fromMember ?? null },
      };
    };

    if (actionKind === 'ask_peer') {
      if (!cache.askBySourceRun) {
        cache.askBySourceRun = indexBySource('ask', (p) => p.payload?.inline !== true);
      }
      const askPost = cache.askBySourceRun.get(srcRunId) ?? null;
      if (!askPost) {
        return readSeatPeerFailure() ?? { status: 'missing' };
      }
      const askChildRuns = runsByTrigger.get(askPost.id) ?? [];
      if (askChildRuns.some((r) => isActiveForCurrentGather(caseRecord, r))) {
        return { status: 'in_flight' };
      }
      const askBc = store.posts.getGatherBroadcastForSolicit(askPost.id);
      if (!askBc) {
        const seatFail = readSeatPeerFailure();
        if (seatFail) {
          // 若仍持有可重试 returnHold（如 ask_return 准备失败且 ask_gather 尚未落库），严禁误判已完卷提前广播原 Q
          const hasPendingHold = Number(caseRecord?.returnHolds?.[String(askPost.id)] || 0) > 0;
          return hasPendingHold
            ? { status: 'hold_failed', failure: seatFail.failure }
            : seatFail;
        }
        return { status: 'missing' };
      }
      // 追踪该 askPost 的最新有效返航 Run（避开已退还 returnHold 的失败首试，兼容重试换绑 controlPost.id）
      const returnRuns = runs.filter(
        (r) =>
          r &&
          r.memberId === askPost.fromMember &&
          (r.triggerPostId === askBc.id ||
            (r.input?.phase === 'ask_return' && r.input?.askPostId === askPost.id)),
      );
      if (returnRuns.some((r) => isActiveForCurrentGather(caseRecord, r))) {
        return { status: 'in_flight' };
      }
      const validReturnRuns = returnRuns.filter((r) => r.result?.returnHoldRestored !== true);
      const returnRun = validReturnRuns.at(-1) ?? null;
      if (!returnRun) {
        const hasPendingHold = Number(caseRecord?.returnHolds?.[String(askPost.id)] || 0) > 0;
        const seatFail = readSeatPeerFailure();
        if (seatFail) {
          // 仍持有可重试 returnHold 的返航失败不得视作已完卷回复，避免提前写出缺少返航续答的原齐卷广播
          return hasPendingHold
            ? { status: 'hold_failed', failure: seatFail.failure }
            : seatFail;
        }
        // 二次返航消费 hold 时已清除历史 peerActionFailure；若最新返航 Run 因 preStartBlocked 退还 hold，读取其真实失败原因
        const restoredReturnRun = returnRuns.filter((r) => r.result?.returnHoldRestored === true).at(-1) ?? null;
        if (restoredReturnRun) {
          const failReason = restoredReturnRun.reason || (restoredReturnRun.status ? `run_${restoredReturnRun.status}` : 'return_failed');
          const failClass = restoredReturnRun.status === 'cancelled' ? 'interrupted' : 'fault';
          const failure = {
            action: 'ask_return',
            code: failReason,
            reason: failReason,
            exitClass: failClass,
            sourceRunId: srcRunId,
            memberId: currentPost.fromMember ?? null,
          };
          return hasPendingHold
            ? { status: 'hold_failed', failure }
            : { status: 'action_failed', post: currentPost, failure };
        }
        return { status: 'missing' };
      }
      if (returnRun.status !== 'completed') return { status: 'missing' };
      const nextPost = findNextPost(returnRun.triggerPostId, returnRun.id);
      if (!nextPost) return { status: 'missing' };
      currentPost = nextPost;
      continue;
    }

    if (!cache.handoverBySourceRun) {
      cache.handoverBySourceRun = indexBySource('handover');
    }
    const hoPost = cache.handoverBySourceRun.get(srcRunId) ?? null;
    if (!hoPost) {
      const seatFail = readSeatPeerFailure();
      if (seatFail) return seatFail;
      if (isHandoverPendingForCurrentGather(caseRecord, runsById.get(srcRunId) ?? null, isHandoverPending)) {
        return { status: 'in_flight' };
      }
      return { status: 'missing' };
    }
    const hoRuns = runsByTrigger.get(hoPost.id) ?? [];
    if (hoRuns.some((r) => isActiveForCurrentGather(caseRecord, r))) {
      return { status: 'in_flight' };
    }
    const hoRun = hoRuns.at(-1) ?? null;
    if (!hoRun || hoRun.status !== 'completed') return { status: 'missing' };
    const nextPost = findNextPost(hoPost.id, hoRun.id);
    if (!nextPost) return { status: 'missing' };
    currentPost = nextPost;
  }
  return { status: 'missing' };
}

export function evaluateGatherStatus(caseRecord, solicitPost, store, { isHandoverPending = null } = {}) {
  const required = Array.isArray(solicitPost?.toMembers) ? solicitPost.toMembers : [];
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  const replyPosts = store.posts.listRepliesForSolicit(solicitPost.id, { viewer: 'internal_gather' });

  const replyByMember = new Map();
  for (const p of replyPosts) {
    if (p.kind === 'reply' && p.refPostId === solicitPost.id && p.fromMember) {
      replyByMember.set(p.fromMember, p);
    }
  }
  const inFlightMembers = new Set(
    runs
      .filter((r) => r.triggerPostId === solicitPost.id && isActiveForCurrentGather(caseRecord, r))
      .map((r) => r.memberId),
  );
  const actionFailures = [];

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
        isHandoverPending,
      });
      if (resolved.status === 'in_flight') {
        replyByMember.delete(memberId);
        inFlightMembers.add(memberId);
      } else if (resolved.status === 'reply' && resolved.post) {
        replyByMember.set(memberId, resolved.post);
      } else if (resolved.status === 'action_failed' && resolved.post) {
        replyByMember.set(memberId, resolved.post);
        if (resolved.failure) actionFailures.push(resolved.failure);
      } else if (resolved.status === 'hold_failed') {
        replyByMember.delete(memberId);
        if (resolved.failure) actionFailures.push(resolved.failure);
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
    actionFailures,
    allRepliesPresent: required.length > 0 && missingReplyMembers.length === 0,
    anyInFlight: inFlightMembers.size > 0,
  };
}

/**
 * 严格限定于当前齐卷 solicitPost 与当前 segment 的活跃兄弟判定（复用 evaluateGatherStatus 链路）：
 * - 绝不计入旧段遗留 Run（r.segment !== caseRecord.segment）或轮内 inline 子 Run（r.input?.inline === true）；
 * - 排除当前正在失败收口的 Run 后，仅当本段齐卷队列中仍有可驱动本段齐卷推进的在途席位时返回 true。
 */
export function hasOtherActiveConsultSiblings({
  caseRecord,
  solicitPost,
  excludeRunId = null,
  store,
  isHandoverPending = null,
} = {}) {
  if (!caseRecord || !solicitPost || !store) return false;
  const filteredRuns = (caseRecord.runs || []).filter(
    (r) => r && !(excludeRunId && r.id === excludeRunId && isActiveRunStatus(r.status)),
  );
  const scopedHandoverPending = typeof isHandoverPending === 'function'
    ? (runId) => !(excludeRunId && runId === excludeRunId) && isHandoverPending(runId)
    : null;
  const gather = evaluateGatherStatus(
    { ...caseRecord, runs: filteredRuns },
    solicitPost,
    store,
    { isHandoverPending: scopedHandoverPending },
  );
  return gather.anyInFlight;
}

export function findOriginConsultSolicitPost(caseRecord, triggerPost, originTc, getPostByIdInternal) {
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
    if (isConsultSolicit(direct)) return direct;
  }
  const visited = new Set();
  let cur = triggerPost;
  while (cur) {
    if (visited.has(cur.id)) break;
    visited.add(cur.id);
    if (isConsultSolicit(cur)) return cur;
    const nextRefId = cur.refPostId ?? cur.payload?.askPostId ?? null;
    if (!Number.isSafeInteger(nextRefId) || nextRefId < 1) break;
    cur = getPostByIdInternal(caseRecord, nextRefId);
  }
  if (Number.isSafeInteger(caseRecord?.currentQ) && caseRecord.currentQ >= 1) {
    const fallbackQ = getPostByIdInternal(caseRecord, caseRecord.currentQ);
    if (isConsultSolicit(fallbackQ)) return fallbackQ;
  }
  return null;
}

/**
 * 计算 salon 盲写齐卷后的下一公开轮次：基于历史 salon_turn 最大轮次递增（盲写本身至少占第 1 轮），
 * 避免按初始 startMode 回退覆盖真实阶段与轮次历史。
 */
export function computeNextSalonRoundAfterBlindGather(caseRecord, store = null) {
  let maxRound = null;
  for (const r of caseRecord?.runs || []) {
    if (!r) continue;
    const isSalonTurn = r.input?.turnContext?.stage === 'salon_turn' || r.input?.phase === 'salon_turn';
    if (!isSalonTurn || r.input?.phase === 'ask_reply') continue;
    let runRound = r.input?.turnContext?.round;
    if (!Number.isSafeInteger(runRound) || runRound < 1) {
      const trig =
        r.triggerPostId && store?.posts?.getPostById
          ? store.posts.getPostById(r.triggerPostId, { viewer: 'internal_gather' })
          : null;
      runRound = Number(trig?.payload?.round ?? 1);
    }
    if (Number.isSafeInteger(runRound) && (maxRound === null || runRound > maxRound)) {
      maxRound = runRound;
    }
  }
  return computeNextSalonRoundAfterBlind(maxRound);
}

export function computeSalonRoundUnanimousMembers(caseRecord, plan, targetRound, store) {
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
    if (runRound === targetRound) roundByRunId.set(r.id, r);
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
    if (!reply.payload?.actionError && (actKind === 'ask_peer' || actKind === 'handover' || actKind === 'ask_human')) continue;
    const isExplicitComplete =
      actKind === 'complete' &&
      reply.payload.action.implicit !== true &&
      !reply.payload?.actionError;
    if (isExplicitComplete) unanimous.add(reply.fromMember);
    else unanimous.clear();
  }
  return [...unanimous];
}
