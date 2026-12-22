// Case 齐卷状态评估与回复快照纯辅助子模块（Sidecar 层）：单向无环、零 store/adapters/mcp/ui 导入。
import { extractTextPreview } from '../shared/contract.mjs';
import { isActiveRunStatus, isPlainObject } from '../shared/primitives.mjs';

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

/**
 * 追踪 consult 席位的回合末 ask_peer/handover 续接答卷；
 * 单次建立按 kind/sourceRunId/triggerPostId 的局部索引缓存，避免事务内循环重复扫描全表 posts。
 */
export function resolveConsultFinalReplyForMember({ caseRecord, initialReply, store, runs }) {
  const runsByTrigger = new Map();
  for (const r of runs) {
    if (!r || r.triggerPostId === null || r.triggerPostId === undefined) continue;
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

    if (actionKind === 'ask_peer') {
      if (!cache.askBySourceRun) {
        cache.askBySourceRun = indexBySource('ask', (p) => p.payload?.inline !== true);
      }
      const askPost = cache.askBySourceRun.get(srcRunId) ?? null;
      if (!askPost) return { status: 'missing' };
      const askChildRuns = runsByTrigger.get(askPost.id) ?? [];
      if (askChildRuns.some((r) => isActiveRunStatus(r.status))) {
        return { status: 'in_flight' };
      }
      const askBc = store.posts.getGatherBroadcastForSolicit(askPost.id);
      if (!askBc) return { status: 'missing' };
      const returnRun = (runsByTrigger.get(askBc.id) ?? []).find((r) => r.memberId === askPost.fromMember) ?? null;
      if (!returnRun) return { status: 'missing' };
      if (isActiveRunStatus(returnRun.status)) return { status: 'in_flight' };
      if (returnRun.status !== 'completed') return { status: 'missing' };
      const nextPost = findNextPost(askBc.id, returnRun.id);
      if (!nextPost) return { status: 'missing' };
      currentPost = nextPost;
      continue;
    }

    if (!cache.handoverBySourceRun) {
      cache.handoverBySourceRun = indexBySource('handover');
    }
    const hoPost = cache.handoverBySourceRun.get(srcRunId) ?? null;
    if (!hoPost) return { status: 'missing' };
    const hoRuns = runsByTrigger.get(hoPost.id) ?? [];
    if (hoRuns.some((r) => isActiveRunStatus(r.status))) {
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

export function evaluateGatherStatus(caseRecord, solicitPost, store) {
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
      .filter((r) => r.triggerPostId === solicitPost.id && isActiveRunStatus(r.status))
      .map((r) => r.memberId),
  );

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
    if (!reply.payload?.actionError && (actKind === 'ask_peer' || actKind === 'handover')) continue;
    const isExplicitComplete =
      actKind === 'complete' &&
      reply.payload.action.implicit !== true &&
      !reply.payload?.actionError;
    if (isExplicitComplete) unanimous.add(reply.fromMember);
    else unanimous.clear();
  }
  return [...unanimous];
}
