// Case 统一状态推进器（Sidecar 层）：
// 承载 single / consult / review_loop / salon 四模板状态推进（短事务落账、事务外异步启动）。
import { ContractError, ERROR_CODES, extractTextPreview } from '../shared/contract.mjs';
import { classifyReviewVerdict } from '../shared/peer.mjs';
import { isActiveRunStatus, isPlainObject } from '../shared/primitives.mjs';
import {
  findCaseMember,
  reserveEndTurnAskPeer,
  reserveEndTurnHandover,
} from './peer.mjs';

const REWORK_VERDICT_SET = new Set([
  'changes_requested',
  'request_changes',
  'needs_changes',
  'needs_rework',
  'revise',
  'reject',
  'rejected',
]);
const APPROVE_VERDICT_SET = new Set(['approve', 'approved', 'pass', 'passed', 'lgtm']);

function readReplyText(post) {
  if (!post || typeof post !== 'object') return '';
  const p = isPlainObject(post.payload) ? post.payload : post;
  return typeof p.text === 'string' && p.text.trim() ? p.text.trim() : '';
}

/**
 * 判定已齐卷的评审答卷是否包含需要返工的修改意见。
 */
export function hasActionableReviewFindings(replies) {
  if (!Array.isArray(replies) || replies.length === 0) return false;
  for (const r of replies) {
    const p = isPlainObject(r?.payload) ? r.payload : r;
    const verdict = typeof p?.verdict === 'string' ? p.verdict.trim().toLowerCase() : '';
    if (p?.needsRework === true || REWORK_VERDICT_SET.has(verdict)) {
      return true;
    }
    if (p?.needsRework === false || APPROVE_VERDICT_SET.has(verdict)) {
      continue;
    }
    const text = readReplyText(r);
    if (!text) continue;
    if (classifyReviewVerdict(text) === 'changes_requested') return true;
  }
  return false;
}

function canSingleAutoCloseOnComplete(actionEval) {
  if (!actionEval) return true;
  return actionEval.ok === true && actionEval.action?.action === 'complete';
}

function countReworksUsed(caseRecord) {
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  let count = 0;
  for (const r of runs) {
    if (r?.input?.phase === 'rework') count += 1;
  }
  return count;
}

function pickAuthorMember(caseRecord) {
  const members = Array.isArray(caseRecord?.members) ? caseRecord.members : [];
  return (
    members.find((m) => m.role === 'author') ??
    members.find((m) => m.purpose === 'implement') ??
    members[0] ??
    null
  );
}

/**
 * P0-3：为返工（rework）选取具有明确写职责（purpose==='implement' || access==='write'）的作者成员；
 * 绝不把只读顾问强覆盖成写者。
 */
function pickWritableAuthorMember(caseRecord) {
  const members = Array.isArray(caseRecord?.members) ? caseRecord.members : [];
  return (
    members.find((m) => m && m.role === 'author' && (m.purpose === 'implement' || m.access === 'write')) ??
    members.find((m) => m && (m.purpose === 'implement' || m.access === 'write')) ??
    null
  );
}

function pickReviewerMembers(caseRecord) {
  const members = Array.isArray(caseRecord?.members) ? caseRecord.members : [];
  const author = pickAuthorMember(caseRecord);
  const explicit = members.filter((m) => m.role === 'reviewer' || m.purpose === 'review');
  if (explicit.length > 0) return explicit;
  return members.filter((m) => m.id !== author?.id);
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

function evaluateGatherStatus(caseRecord, solicitPost, store = null) {
  const required = Array.isArray(solicitPost?.toMembers) ? solicitPost.toMembers : [];
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];

  // P1-3：直接信赖完整 Store 契约定向查回复帖（打破 getCase 默认 100 帖分页截断）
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
        ...inputExtra,
      },
    };
  }

  function reserveRunsOrWait({
    caseRecord,
    triggerPostId = null,
    triggerPost = null,
    expectedSegment = caseRecord.segment,
    runs,
    useReturnHoldPostId = null,
    defaultReason = 'reserve_failed',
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
        transitionCaseWaiting(caseRecord, reason, { expectedSegment });
      }
      if (rethrow) throw err;
      return { ok: false, stale: isStale, reason, err };
    }
  }

  function settleSingleCaseOutcome({ caseRecord, settledRun, settledPost, actionEval, stopped = false }) {
    if (settledRun.status === 'completed' && canSingleAutoCloseOnComplete(actionEval)) {
      transitionCaseClosed(caseRecord, {
        acceptVersion: settledPost?.id ?? undefined,
        summary: '单发委托已完成并交付。',
        expectedSegment: caseRecord.segment,
      });
      return { action: 'closed' };
    }
    if (settledRun.status === 'cancelled' && settledRun.reason === 'cancelled_before_send') {
      transitionCaseClosed(caseRecord, {
        summary: '单发委托在发送前已取消并关闭。',
        expectedSegment: caseRecord.segment,
      });
      return { action: 'closed', reason: 'cancelled_before_send' };
    }
    if (settledRun.status === 'completed') {
      if (stopped) {
        const hasSuccessorAction = Boolean(
          actionEval?.ok &&
          (actionEval.action?.action === 'ask_peer' || actionEval.action?.action === 'handover'),
        );
        if (hasSuccessorAction) {
          transitionCaseWaiting(caseRecord, 'stopped_during_settlement', { expectedSegment: caseRecord.segment });
          return { action: 'waiting', reason: 'stopped_during_settlement' };
        }
        const reason = actionEval?.ok === false
          ? resolveActionErrorReason(actionEval)
          : (actionEval?.action?.action === 'ask_human' ? 'ask_human' : 'stopped_during_settlement');
        transitionCaseWaiting(caseRecord, reason, { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason };
      }
      const reason = actionEval?.ok === false
        ? resolveActionErrorReason(actionEval)
        : (actionEval?.action?.action || 'action_required');
      transitionCaseWaiting(caseRecord, reason, { expectedSegment: caseRecord.segment });
      return { action: 'waiting', reason };
    }
    const reason = stopped ? 'stopped_during_settlement' : `run_${settledRun.status}`;
    transitionCaseWaiting(caseRecord, reason, { expectedSegment: caseRecord.segment });
    return { action: 'waiting', reason };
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

  function gatherAskRepliesAndLaunchReturnSync({ caseRecord, askPost, existingBroadcast = null }) {
    let broadcastPost = existingBroadcast ?? getExistingGatherBroadcast(caseRecord, askPost.id);
    let repliesSnapshot = [];

    if (broadcastPost) {
      repliesSnapshot = Array.isArray(broadcastPost.payload?.replies) ? broadcastPost.payload.replies : [];
      const alreadyReturned = (caseRecord.runs || []).some((r) => r.triggerPostId === broadcastPost.id);
      if (alreadyReturned) {
        store.refundBudget({ caseId: caseRecord.id, amount: 0, holdPostId: askPost.id, refundHold: true });
        return { action: 'refunded_duplicate_hold', broadcastPost };
      }
    } else {
      const gather = evaluateGatherStatus(caseRecord, askPost, store);
      if (!gather.allRepliesPresent) {
        if (!gather.anyInFlight) {
          store.refundBudget({ caseId: caseRecord.id, amount: 0, holdPostId: askPost.id, refundHold: true });
          transitionCaseWaiting(caseRecord, 'peer_ask_incomplete', { expectedSegment: caseRecord.segment });
          return { action: 'waiting', reason: 'peer_ask_incomplete' };
        }
        return { action: 'awaiting_more_peer_replies' };
      }
      repliesSnapshot = buildGatherRepliesSnapshot(gather.replies);
      const bcRes = store.posts.appendBroadcast({
        caseId: caseRecord.id,
        segment: caseRecord.segment,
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
      });
      broadcastPost = bcRes.post;
      const firstActionErr = gather.replies.find((r) => r.payload?.actionError)?.payload?.actionError ?? null;
      if (firstActionErr) {
        store.refundBudget({ caseId: caseRecord.id, amount: 0, holdPostId: askPost.id, refundHold: true });
        const reason = resolveActionErrorReason(firstActionErr);
        transitionCaseWaiting(caseRecord, reason, { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason, broadcastPost };
      }
    }

    const returnMember = findCaseMember(caseRecord, askPost.fromMember);
    if (!returnMember) {
      store.refundBudget({ caseId: caseRecord.id, amount: 0, holdPostId: askPost.id, refundHold: true });
      transitionCaseWaiting(caseRecord, 'return_member_missing', { expectedSegment: caseRecord.segment });
      return { action: 'waiting', reason: 'return_member_missing' };
    }
    const returnAccess = askPost.payload?.returnAccess ?? returnMember.access;
    const returnPurpose = askPost.payload?.returnPurpose ?? returnMember.purpose;
    const ownedWt = (caseRecord.workspaces || []).find(
      (ws) => ws && ws.kind === 'worktree' && ws.ownerCaseId === caseRecord.id,
    );
    const rsv = reserveRunsOrWait({
      caseRecord,
      triggerPostId: broadcastPost.id,
      expectedSegment: caseRecord.segment,
      useReturnHoldPostId: askPost.id,
      defaultReason: 'return_reserve_failed',
      runs: [
        makeRunSpec({
          caseRecord,
          triggerPost: broadcastPost,
          member: returnMember,
          phase: 'ask_return',
          accessOverride: returnAccess,
          purposeOverride: returnPurpose,
          workspaceId: returnAccess === 'write' ? (ownedWt?.id ?? askPost.payload?.returnWorkspaceId ?? null) : null,
          inputExtra: {
            askPostId: askPost.id,
            gatherPostId: broadcastPost.id,
            origPhase: askPost.payload?.returnPhase ?? null,
          },
        }),
      ],
    });
    if (!rsv.ok) {
      store.refundBudget({ caseId: caseRecord.id, amount: 0, holdPostId: askPost.id, refundHold: true });
      return { action: 'waiting', reason: rsv.reason };
    }
    return {
      action: 'launched_ask_return',
      broadcastPost,
      launchItems: [{
        caseRecord,
        run: rsv.reserved.runs[0],
        member: returnMember,
        triggerPost: broadcastPost,
        replies: repliesSnapshot,
        requireExistingWorkspace: returnAccess === 'write' && caseRecord.config?.workspace?.mode !== 'direct',
      }],
    };
  }

  /**
   * P1-11：resume 时检查暂停期间答齐/失联的 return_holds_json，明确消费触发返航或按规则退回，绝不永久冻结额度。
   */
  function settlePendingReturnHoldsOnResume({ fresh, next }) {
    const holds = isPlainObject(fresh?.returnHolds) ? Object.entries(fresh.returnHolds) : [];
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
        if (next === 'continue' && !launched) {
          const latestForAsk = store.getCase(fresh.id, { viewer: 'internal_gather' });
          const res = gatherAskRepliesAndLaunchReturnSync({
            caseRecord: latestForAsk,
            askPost,
            existingBroadcast: existingBc,
          });
          if (res?.action === 'launched_ask_return') {
            launched = res;
          }
        } else {
          store.refundBudget({ caseId: fresh.id, amount: 0, holdPostId: askPost.id, refundHold: true });
        }
      } else if (!gather.anyInFlight || askPost.segment < fresh.segment) {
        // P1-11：切段后属于旧段的在途 ask 返航完成后不会自动推进新段，明确退回预留额度并清空 hold
        store.refundBudget({ caseId: fresh.id, amount: 0, holdPostId: askPost.id, refundHold: true });
      }
    }
    return launched;
  }

  async function launchReworkI2({
    caseRecord,
    gatherPost,
    triggerPost = null,
    deliveryPostId,
    message = null,
    segment = null,
  }) {
    // P0-3：仅选取明确具备写职责的作者成员，并用同一 effectiveAuthor 贯穿能力检查、原树重挂、写锁登记与启动
    const rawAuthor = pickWritableAuthorMember(caseRecord);
    const targetSegment = Number.isSafeInteger(segment) ? segment : caseRecord.segment;
    if (!rawAuthor) {
      transitionCaseWaiting(caseRecord, 'writable_author_missing', { expectedSegment: targetSegment });
      return { action: 'waiting', reason: 'writable_author_missing' };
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
      transitionCaseWaiting(caseRecord, err?.details?.reason || 'driver_unavailable', { expectedSegment: targetSegment });
      return { action: 'waiting', reason: err?.details?.reason || 'driver_unavailable' };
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
      transitionCaseWaiting(caseRecord, err?.details?.reason || 'workspace_busy', { expectedSegment: targetSegment });
      return { action: 'waiting', reason: err?.details?.reason || 'workspace_busy' };
    }

    // 重查状态与段号：若准备期间被暂停/切段，绝不预留或启动 I2（保留已写入的 broadcast）
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running' || fresh.segment !== targetSegment) {
      return { action: 'intercepted', reason: 'state_changed_before_rework' };
    }
    if (fresh.remainingRuns < 1) {
      transitionCaseWaiting(fresh, 'budget_exhausted', { expectedSegment: targetSegment });
      return { action: 'waiting', reason: 'budget_exhausted' };
    }

    // P1-6：人工 resume(next='rework') 以本次 controlPost.id 作 trigger_post_id，避免撞 UNIQUE(trigger_post_id, member_id)
    const effectiveTriggerPost = triggerPost ?? gatherPost;
    const rsv = reserveRunsOrWait({
      caseRecord: fresh,
      triggerPostId: effectiveTriggerPost.id,
      expectedSegment: targetSegment,
      runs: [
        makeRunSpec({
          caseRecord: fresh,
          triggerPost: effectiveTriggerPost,
          member: effectiveAuthor,
          phase: 'rework',
          workspaceId: workspaceInfo?.workspaceId ?? null,
          inputExtra: {
            gatherPostId: gatherPost.id,
            deliveryPostId: deliveryPostId ?? gatherPost.payload?.deliveryPostId ?? fresh.currentV ?? null,
            ...(message ? { message } : {}),
          },
        }),
      ],
    });
    if (!rsv.ok) {
      return rsv.stale
        ? { action: 'intercepted', reason: rsv.err?.details?.reason || 'state_changed_before_rework' }
        : { action: 'waiting', reason: rsv.reason };
    }
    const reworkRun = rsv.reserved.runs[0];
    const effectiveDeliveryId = deliveryPostId ?? gatherPost.payload?.deliveryPostId ?? fresh.currentV ?? null;
    const deliveryPost = effectiveDeliveryId ? getPostByIdInternal(fresh, effectiveDeliveryId) : null;
    launchSingle(fresh, reworkRun, effectiveAuthor, effectiveTriggerPost, {
      workspaceInfo,
      deliveryPost,
      replies: gatherPost.payload?.replies ?? [],
    });
    return { action: 'launched_rework', run: reworkRun };
  }

  /**
   * 仅同步完成 `broadcast(ref_post_id = Q)` 与 `reserveRuns` 预留（零 await，确保与 settleRun 间无暂停穿透窗口）；
   * 工作树 attachExistingWorktree 核验在异步启动前执行（或发送前重查拦截）。
   */
  function gatherAndMaybeReserveReworkSync({ caseRecord, solicitPost, triggerRun }) {
    const existingBroadcast = getExistingGatherBroadcast(caseRecord, solicitPost.id);
    if (existingBroadcast) {
      return { broadcastPost: existingBroadcast, broadcastCreated: false, reservedRework: null };
    }
    const gather = evaluateGatherStatus(caseRecord, solicitPost, store);
    if (!gather.allRepliesPresent) {
      return { broadcastPost: null, broadcastCreated: false, reservedRework: null, gather };
    }

    const repliesSnapshot = buildGatherRepliesSnapshot(gather.replies);
    const deliveryPostId = solicitPost.payload?.deliveryPostId ?? caseRecord.currentV ?? null;
    const author = pickAuthorMember(caseRecord);
    const bcRes = store.posts.appendBroadcast({
      caseId: caseRecord.id,
      segment: caseRecord.segment,
      refPostId: solicitPost.id,
      fromMember: null,
      toMembers: author ? [author.id] : [],
      payload: {
        kind: 'gather',
        solicitPostId: solicitPost.id,
        deliveryPostId,
        independentReview: solicitPost.payload?.independentReview === true,
        replyPostIds: gather.replies.map((p) => p.id),
        replies: repliesSnapshot,
      },
    });
    const broadcastPost = bcRes.post;

    if (caseRecord.template === 'consult') {
      transitionCaseWaiting(caseRecord, 'consult_gathered', { expectedSegment: caseRecord.segment });
      return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
    }

    if (caseRecord.template === 'salon') {
      const anyStop = gather.replies.some((r) => {
        const act = r.payload?.action;
        if (!act || act.implicit === true) return false;
        return act.action === 'complete' || act.action === 'ask_human';
      });
      if (anyStop) {
        const hasAskHuman = gather.replies.some((r) => r.payload?.action?.action === 'ask_human');
        transitionCaseWaiting(caseRecord, hasAskHuman ? 'ask_human' : 'salon_completed', { expectedSegment: caseRecord.segment });
        return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
      }
      const firstActionErr = gather.replies.find((r) => r.payload?.actionError)?.payload?.actionError ?? null;
      if (firstActionErr) {
        transitionCaseWaiting(caseRecord, resolveActionErrorReason(firstActionErr), { expectedSegment: caseRecord.segment });
        return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
      }
      const nextMember = caseRecord.members[0];
      const turnSolicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: [nextMember.id],
        refPostId: broadcastPost.id,
        payload: {
          independentReview: false,
          phase: 'salon_turn',
          round: 2,
          gatherPostId: broadcastPost.id,
        },
      };
      const rsv = reserveRunsOrWait({
        caseRecord,
        triggerPost: turnSolicitSpec,
        expectedSegment: caseRecord.segment,
        runs: [makeRunSpec({ caseRecord, triggerPost: turnSolicitSpec, member: nextMember, phase: 'salon_turn', accessOverride: 'read', inputExtra: { gatherPostId: broadcastPost.id } })],
      });
      if (!rsv.ok) {
        return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
      }
      return {
        broadcastPost,
        broadcastCreated: bcRes.created,
        reservedRework: null,
        launchItems: [{
          caseRecord,
          run: rsv.reserved.runs[0],
          member: nextMember,
          triggerPost: rsv.reserved.triggerPost,
          replies: repliesSnapshot,
        }],
        gather,
      };
    }

    // review_loop：即使 remaining_runs === 0 也已落账 broadcast；若答卷含畸形/被拒/未闭合截断动作，保留报告并交人裁决
    const firstActionErr = gather.replies.find((r) => r.payload?.actionError)?.payload?.actionError ?? null;
    if (firstActionErr) {
      transitionCaseWaiting(caseRecord, resolveActionErrorReason(firstActionErr), { expectedSegment: caseRecord.segment });
      return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
    }
    const needsRework = hasActionableReviewFindings(gather.replies);
    const maxReworks = Number(caseRecord.config?.maxReworks ?? 0);
    const reworksUsed = countReworksUsed(caseRecord);
    const wsReusable = isCaseWorktreeReusable(caseRecord);

    if (!needsRework) {
      transitionCaseWaiting(caseRecord, 'review_completed', { expectedSegment: caseRecord.segment });
      return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
    }
    if (reworksUsed >= maxReworks) {
      transitionCaseWaiting(caseRecord, 'max_reworks_reached', { expectedSegment: caseRecord.segment });
      return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
    }
    if (caseRecord.remainingRuns < 1) {
      transitionCaseWaiting(caseRecord, 'budget_exhausted', { expectedSegment: caseRecord.segment });
      return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
    }
    const rawWritableAuthor = pickWritableAuthorMember(caseRecord);
    if (!wsReusable || !rawWritableAuthor) {
      transitionCaseWaiting(caseRecord, rawWritableAuthor ? 'workspace_busy' : 'writable_author_missing', { expectedSegment: caseRecord.segment });
      return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
    }
    const effectiveAuthor = { ...rawWritableAuthor, purpose: 'implement', access: 'write' };

    const ownedWt = (caseRecord.workspaces || []).find(
      (ws) => ws && ws.kind === 'worktree' && ws.ownerCaseId === caseRecord.id,
    );
    const rsv = reserveRunsOrWait({
      caseRecord,
      triggerPostId: broadcastPost.id,
      expectedSegment: caseRecord.segment,
      runs: [
        makeRunSpec({
          caseRecord,
          triggerPost: broadcastPost,
          member: effectiveAuthor,
          phase: 'rework',
          workspaceId: ownedWt?.id ?? null,
          inputExtra: {
            gatherPostId: broadcastPost.id,
            deliveryPostId,
            fromReviewQ: solicitPost.id,
          },
        }),
      ],
    });
    if (!rsv.ok) {
      return { broadcastPost, broadcastCreated: bcRes.created, reservedRework: null, gather };
    }
    const reworkRun = rsv.reserved.runs[0];
    const deliveryPost = deliveryPostId ? getPostByIdInternal(caseRecord, deliveryPostId) : null;

    return {
      broadcastPost,
      broadcastCreated: bcRes.created,
      reservedRework: reworkRun,
      launchItems: [{
        caseRecord,
        run: reworkRun,
        member: effectiveAuthor,
        triggerPost: broadcastPost,
        deliveryPost,
        replies: repliesSnapshot,
        requireExistingWorkspace: caseRecord.config?.workspace?.mode !== 'direct',
        fromGatherAfterRunId: triggerRun?.id ?? null,
      }],
      gather,
    };
  }

  /**
   * 推进刚启动的 Case（四模板统一入口；透传 precheckedCapsByMemberId 与请求级冻结 dispatcher 避免二次探测与 TOCTOU）。
   */
  async function advanceOnCaseStart({ caseRecord, precheckedCapsByMemberId = null, dispatcher: dispatcherOverride = null }) {
    const d = dispatcherOverride ?? dispatcher;
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };

    if (fresh.template === 'single') {
      const m = fresh.members[0];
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
      const members = fresh.members;
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: members.map((m) => m.id),
        payload: {
          independentReview: fresh.config?.independentReview === true,
          phase: 'consult',
        },
      };
      const rsv = reserveRunsOrWait({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        expectedSegment: fresh.segment,
        runs: members.map((m) => makeRunSpec({ caseRecord: fresh, triggerPost: solicitSpec, member: m, phase: 'consult', accessOverride: 'read', dispatcherOverride: d })),
      });
      if (!rsv.ok) {
        if (rsv.reason === 'budget_exhausted') return { action: 'waiting', reason: 'budget_exhausted' };
        throw rsv.err;
      }
      const { reserved } = rsv;
      scheduleLaunchBatch(
        reserved.runs.map((r) => ({
          caseRecord: fresh,
          run: r,
          member: findCaseMember(fresh, r.memberId),
          triggerPost: reserved.triggerPost,
          dispatcher: d,
        })),
      );
      return { action: 'launched', runs: reserved.runs };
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
      const author = pickWritableAuthorMember(fresh) ?? pickAuthorMember(fresh);
      if (!author) {
        transitionCaseWaiting(fresh, 'author_missing', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'author_missing' };
      }
      if (fresh.remainingRuns < 1) {
        transitionCaseWaiting(fresh, 'budget_exhausted', { expectedSegment: fresh.segment });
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
      const { reserved } = reserveRunsOrWait({
        caseRecord: latest,
        triggerPostId: ctrlPost.id,
        expectedSegment: fresh.segment,
        rethrow: true,
        runs: [
          makeRunSpec({
            caseRecord: latest,
            triggerPost: ctrlPost,
            member: effectiveAuthor,
            phase: 'implement',
            workspaceId: workspaceInfo?.workspaceId ?? null,
            dispatcherOverride: d,
          }),
        ],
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
      const startMode = fresh.config?.startMode || 'blind_parallel';
      if (startMode === 'blind_parallel') {
        const members = fresh.members;
        const solicitSpec = {
          kind: 'solicit',
          fromMember: null,
          toMembers: members.map((m) => m.id),
          payload: {
            independentReview: true,
            phase: 'salon_blind',
            round: 1,
          },
        };
        const rsv = reserveRunsOrWait({
          caseRecord: fresh,
          triggerPost: solicitSpec,
          expectedSegment: fresh.segment,
          runs: members.map((m) => makeRunSpec({ caseRecord: fresh, triggerPost: solicitSpec, member: m, phase: 'salon_blind', accessOverride: 'read', dispatcherOverride: d })),
        });
        if (!rsv.ok) {
          if (rsv.reason === 'budget_exhausted') return { action: 'waiting', reason: 'budget_exhausted' };
          throw rsv.err;
        }
        const { reserved } = rsv;
        scheduleLaunchBatch(
          reserved.runs.map((r) => ({
            caseRecord: fresh,
            run: r,
            member: findCaseMember(fresh, r.memberId),
            triggerPost: reserved.triggerPost,
            dispatcher: d,
          })),
        );
        return { action: 'launched', runs: reserved.runs };
      }

      // sequential：首轮顺序发言
      const firstMember = fresh.members[0];
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: [firstMember.id],
        payload: {
          independentReview: false,
          phase: 'salon_turn',
          round: 1,
        },
      };
      const rsv = reserveRunsOrWait({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        expectedSegment: fresh.segment,
        runs: [makeRunSpec({ caseRecord: fresh, triggerPost: solicitSpec, member: firstMember, phase: 'salon_turn', accessOverride: 'read', dispatcherOverride: d })],
      });
      if (!rsv.ok) {
        if (rsv.reason === 'budget_exhausted') return { action: 'waiting', reason: 'budget_exhausted' };
        throw rsv.err;
      }
      const { reserved } = rsv;
      launchSingle(fresh, reserved.runs[0], firstMember, reserved.triggerPost, { dispatcher: d });
      return { action: 'launched', runs: reserved.runs };
    }

    return { action: 'noop' };
  }

  /**
   * 推进人工 resume 后的下一步动作（publish / rework / review / continue）。
   */
  async function advanceOnResume({ caseRecord, resumeInput, controlPost = null }) {
    let fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };
    const next = resumeInput?.next ?? 'continue';

    // P1-11：恢复时显式结算暂停期间答齐/失联的 return_holds_json
    const holdOutcome = settlePendingReturnHoldsOnResume({ fresh, next });
    if (holdOutcome?.action === 'launched_ask_return') {
      if (Array.isArray(holdOutcome.launchItems) && holdOutcome.launchItems.length > 0) {
        scheduleLaunchBatch(holdOutcome.launchItems);
      }
      return holdOutcome;
    }
    fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };

    const effectiveControlPost = controlPost ?? getLatestControlPost(fresh);

    if (next === 'publish') {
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
        transitionCaseWaiting(fresh, 'already_published', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'already_published', broadcastPost: existing };
      }
      const gather = evaluateGatherStatus(fresh, qPost, store);
      if (!gather.allRepliesPresent) {
        transitionCaseWaiting(fresh, 'replies_incomplete', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'replies_incomplete' };
      }
      const bcRes = store.posts.appendBroadcast({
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
      transitionCaseWaiting(fresh, 'published', { expectedSegment: fresh.segment });
      return { action: 'published', broadcastPost: bcRes.post };
    }

    if (next === 'rework') {
      const gatherPost =
        (fresh.currentQ ? getExistingGatherBroadcast(fresh, fresh.currentQ) : null) ??
        getLatestBroadcastPost(fresh) ??
        null;
      if (!gatherPost) {
        transitionCaseWaiting(fresh, 'no_gather_broadcast', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'no_gather_broadcast' };
      }
      return launchReworkI2({
        caseRecord: fresh,
        gatherPost,
        triggerPost: effectiveControlPost,
        deliveryPostId: fresh.currentV ?? gatherPost.payload?.deliveryPostId ?? null,
        message: resumeInput?.message ?? null,
        segment: fresh.segment,
      });
    }

    if (next === 'review') {
      // N2 & P1-C：阻断条件已在 store.controlCase 内按 loadBlockingBlindSolicit 单点校验；此处仅提取失败盲审 Q 成员名册用于重审
      let latestFailedBlindSolicit = null;
      if (fresh.blindReviewPending) {
        const blindSolicits = store.posts
          .listPostsByCaseAndKind(fresh.id, 'solicit', { viewer: 'internal_gather' })
          .filter((p) => p?.payload?.independentReview === true);
        for (const q of blindSolicits) {
          if (!getExistingGatherBroadcast(fresh, q.id)) {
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
        : (fresh.template === 'salon' || fresh.template === 'consult'
            ? (Array.isArray(fresh.members) ? fresh.members : [])
            : pickReviewerMembers(fresh));
      if (reviewers.length === 0) {
        transitionCaseWaiting(fresh, 'reviewers_missing', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'reviewers_missing' };
      }
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: reviewers.map((m) => m.id),
        refPostId: fresh.currentV ?? null,
        payload: {
          independentReview: true,
          explicitReviewRetry: true,
          phase: reviewPhase,
          deliveryPostId: fresh.currentV ?? null,
          ...(resumeInput?.message ? { message: resumeInput.message } : {}),
        },
      };
      const rsv = reserveRunsOrWait({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        expectedSegment: fresh.segment,
        runs: reviewers.map((m) =>
          makeRunSpec({
            caseRecord: fresh,
            triggerPost: solicitSpec,
            member: m,
            phase: reviewPhase,
            accessOverride: 'read',
            purposeOverride: fresh.template === 'review_loop' ? 'review' : m.purpose,
          }),
        ),
      });
      if (!rsv.ok) {
        return { action: 'waiting', reason: rsv.reason };
      }
      const deliveryPost = fresh.currentV ? getPostByIdInternal(fresh, fresh.currentV) : null;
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

    // continue：若存在未齐卷且未公开的 currentQ，收齐则自动公开；若尚未齐卷且为独立盲审，保留原 Q 绝不静默覆盖丢弃
    if (fresh.currentQ) {
      const qPost = getPostByIdInternal(fresh, fresh.currentQ);
      if (qPost && !getExistingGatherBroadcast(fresh, qPost.id)) {
        const gather = evaluateGatherStatus(fresh, qPost, store);
        if (gather.allRepliesPresent) {
          const outcome = gatherAndMaybeReserveReworkSync({ caseRecord: fresh, solicitPost: qPost, triggerRun: null });
          if (outcome.launchItems?.length) scheduleLaunchBatch(outcome.launchItems);
          return { action: 'gathered', broadcastPost: outcome.broadcastPost };
        }
        if (qPost.payload?.independentReview === true) {
          transitionCaseWaiting(fresh, 'blind_review_pending', { expectedSegment: fresh.segment });
          return { action: 'waiting', reason: 'blind_review_pending', pendingSolicitId: qPost.id };
        }
      }
    }

    const targets = Array.isArray(resumeInput?.targetMembers) && resumeInput.targetMembers.length > 0
      ? resumeInput.targetMembers.map((id) => findCaseMember(fresh, id)).filter(Boolean)
      : [fresh.members[0]];
    const latestBc = getLatestBroadcastPost(fresh);
    const solicitSpec = {
      kind: 'solicit',
      fromMember: null,
      toMembers: targets.map((m) => m.id),
      refPostId: latestBc?.id ?? null,
      payload: {
        independentReview: false,
        phase: fresh.template === 'salon' ? 'salon_turn' : 'continue',
        ...(latestBc ? { gatherPostId: latestBc.id } : {}),
        ...(resumeInput?.message ? { message: resumeInput.message } : {}),
      },
    };
    const rsv = reserveRunsOrWait({
      caseRecord: fresh,
      triggerPost: solicitSpec,
      expectedSegment: fresh.segment,
      runs: targets.map((m) =>
        makeRunSpec({
          caseRecord: fresh,
          triggerPost: solicitSpec,
          member: m,
          phase: fresh.template === 'salon' ? 'salon_turn' : 'continue',
          ...(fresh.template === 'salon' ? { accessOverride: 'read' } : {}),
          inputExtra: resumeInput?.message ? { message: resumeInput.message } : {},
        }),
      ),
    });
    if (!rsv.ok) {
      return { action: 'waiting', reason: rsv.reason };
    }
    scheduleLaunchBatch(
      rsv.reserved.runs.map((r) => ({
        caseRecord: fresh,
        run: r,
        member: findCaseMember(fresh, r.memberId),
        triggerPost: rsv.reserved.triggerPost,
        replies: latestBc?.payload?.replies ?? [],
      })),
    );
    return { action: 'continued', runs: rsv.reserved.runs };
  }

  /**
   * 单 Run 结算完成后的同步状态推进（紧随 settleRun 调用，中间无 await 以严守 pause vs gather 原子边界）。
   */
  function advanceAfterRunSettledSync({
    caseRecord,
    settledRun,
    settledPost,
    triggerPost,
    actionEval,
    stoppedDuringSettlement = false,
  }) {
    if (!caseRecord || caseRecord.state !== 'running') {
      return { action: 'sealed_not_running', reason: caseRecord?.state || 'missing' };
    }
    if (settledRun.segment !== caseRecord.segment) {
      return { action: 'stale_segment', reason: 'segment_mismatch' };
    }

    // 轮内 ask_peer 子 Run 由 peerCoordinator 回收，绝不推进 Case 状态机
    if (triggerPost?.kind === 'ask' && triggerPost.payload?.inline === true) {
      return { action: 'inline_peer_handled' };
    }

    // P1-9 & N3：stopRun(parent) 与驱动终态竞争时保留真实终态与报告；仅消费入参 stoppedDuringSettlement
    if (stoppedDuringSettlement) {
      if (caseRecord.template === 'single') {
        return settleSingleCaseOutcome({ caseRecord, settledRun, settledPost, actionEval, stopped: true });
      }
      transitionCaseWaiting(caseRecord, 'stopped_during_settlement', { expectedSegment: caseRecord.segment });
      return { action: 'waiting', reason: 'stopped_during_settlement' };
    }

    // 回合末 ask_peer 的子答卷汇合 → 写 broadcast(ref_post_id = askPost.id) → 消费 returnHold 回到发问者
    if (triggerPost?.kind === 'ask' && triggerPost.payload?.inline !== true) {
      return gatherAskRepliesAndLaunchReturnSync({ caseRecord, askPost: triggerPost });
    }

    const isBlindSolicit =
      triggerPost?.kind === 'solicit' && triggerPost.payload?.independentReview === true;
    const isNonBlindConsultSolicit =
      caseRecord.template === 'consult' &&
      triggerPost?.kind === 'solicit' &&
      !isBlindSolicit;

    function tryHandleEndTurnPeerAction() {
      // 畸形显式动作、被内核规则拒绝的动作或超长截断未闭合动作（未执行）：保留报告并转 waiting
      if (actionEval && actionEval.ok === false && actionEval.hasAction) {
        const reason = resolveActionErrorReason(actionEval);
        transitionCaseWaiting(caseRecord, reason, { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason };
      }

      // 有效的回合末 ask_peer
      if (settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'ask_peer') {
        const askRes = reserveEndTurnAskPeer({
          store,
          dispatcher,
          caseRecord,
          run: settledRun,
          evaluation: actionEval,
          instanceId: getInstanceId(),
        });
        if (!askRes.ok) {
          transitionCaseWaiting(caseRecord, askRes.code || 'peer_ask_rejected', { expectedSegment: caseRecord.segment });
          return { action: 'waiting', reason: askRes.code || 'peer_ask_rejected' };
        }
        return {
          action: 'launched_peer_ask',
          askPost: askRes.askPost,
          launchItems: askRes.runs.map((r) => ({
            caseRecord,
            run: r,
            member: findCaseMember(caseRecord, r.memberId),
            triggerPost: askRes.askPost,
          })),
        };
      }

      // 有效的回合末 handover（需异步准备/校验重挂工作树，交由 settlement 调度 asyncHandover）
      if (settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'handover') {
        return {
          action: 'pending_handover',
          evaluation: actionEval,
        };
      }

      // 有效的 ask_human
      if (settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'ask_human') {
        transitionCaseWaiting(caseRecord, 'ask_human', { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason: 'ask_human' };
      }
      return null;
    }

    // P1-1：非盲审 consult 结算先处理合法回合末动作（ask_peer / handover / ask_human），避免汇合分支先于动作解析返回
    if (isNonBlindConsultSolicit) {
      const peerActionOutcome = tryHandleEndTurnPeerAction();
      if (peerActionOutcome) return peerActionOutcome;
    }

    // 处理独立盲审与 consult/salon_blind 齐卷（任何 independentReview:true 的 solicit 均须先经过齐卷广播，绝不旁路泄露）
    if (
      triggerPost?.kind === 'solicit' &&
      (triggerPost.payload?.independentReview === true ||
        caseRecord.template === 'consult' ||
        (caseRecord.template === 'review_loop' && triggerPost.payload?.phase === 'review') ||
        (caseRecord.template === 'salon' && triggerPost.payload?.phase === 'salon_blind'))
    ) {
      const gather = evaluateGatherStatus(caseRecord, triggerPost, store);
      if (!gather.allRepliesPresent) {
        if (!gather.anyInFlight) {
          transitionCaseWaiting(
            caseRecord,
            caseRecord.template === 'review_loop' ? 'review_incomplete' : 'partial_failure',
            { expectedSegment: caseRecord.segment },
          );
          return { action: 'waiting', reason: 'incomplete_replies' };
        }
        return { action: 'awaiting_more_replies' };
      }

      const outcome = gatherAndMaybeReserveReworkSync({
        caseRecord,
        solicitPost: triggerPost,
        triggerRun: settledRun,
      });
      return {
        action: outcome.launchItems?.length ? 'gathered_and_reserved' : 'gathered',
        broadcastPost: outcome.broadcastPost,
        launchItems: outcome.launchItems ?? [],
      };
    }

    const peerActionOutcome = tryHandleEndTurnPeerAction();
    if (peerActionOutcome) return peerActionOutcome;

    // P0-3：所有模板（含 consult / review_loop / salon）的返工完成收尾，绝不留在空跑 running
    if (settledRun.input?.phase === 'rework') {
      const reason = settledRun.status === 'completed' ? 'rework_completed' : `rework_${settledRun.status}`;
      transitionCaseWaiting(caseRecord, reason, { expectedSegment: caseRecord.segment });
      return { action: 'waiting', reason };
    }

    // N3：single 模板仅在解析成功且语义为 complete（含无尾块隐式完成）或发送前取消时自动关闭；其余一律转 waiting
    if (caseRecord.template === 'single') {
      return settleSingleCaseOutcome({ caseRecord, settledRun, settledPost, actionEval, stopped: false });
    }

    // consult 模板在 ask_return / continue 等非 solicit 阶段完成后收尾，避免滞留 running
    if (caseRecord.template === 'consult') {
      const anyOtherActive = (caseRecord.runs || []).some(
        (r) => r.id !== settledRun.id && isActiveRunStatus(r.status),
      );
      if (!anyOtherActive) {
        const reason = settledRun.status === 'completed' ? 'consult_completed' : `run_${settledRun.status}`;
        transitionCaseWaiting(caseRecord, reason, { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason };
      }
      return { action: 'awaiting_other_runs' };
    }

    // review_loop：I1 完成后自动写 solicit(independentReview: true) 并派发 R1..RN
    if (caseRecord.template === 'review_loop') {
      if (settledRun.status !== 'completed') {
        transitionCaseWaiting(caseRecord, `implement_${settledRun.status}`, { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason: `implement_${settledRun.status}` };
      }
      const reviewers = pickReviewerMembers(caseRecord);
      if (reviewers.length === 0) {
        transitionCaseWaiting(caseRecord, 'reviewers_missing', { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason: 'reviewers_missing' };
      }
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: reviewers.map((m) => m.id),
        refPostId: settledPost?.id ?? null,
        payload: {
          independentReview: true,
          phase: 'review',
          deliveryPostId: settledPost?.id ?? caseRecord.currentV ?? null,
        },
      };
      const rsv = reserveRunsOrWait({
        caseRecord,
        triggerPost: solicitSpec,
        expectedSegment: caseRecord.segment,
        runs: reviewers.map((m) => makeRunSpec({ caseRecord, triggerPost: solicitSpec, member: m, phase: 'review', accessOverride: 'read', purposeOverride: 'review' })),
      });
      if (!rsv.ok) {
        return { action: 'waiting', reason: rsv.reason };
      }
      const solicit = rsv.reserved.triggerPost;
      return {
        action: 'launched_review',
        solicitPost: solicit,
        launchItems: rsv.reserved.runs.map((r) => ({
          caseRecord,
          run: r,
          member: findCaseMember(caseRecord, r.memberId),
          triggerPost: solicit,
          deliveryPost: settledPost,
        })),
      };
    }

    // salon 顺序回合推进（P1-13：明确读取并注入上一席与已公开轮次的 reply 原文）
    if (caseRecord.template === 'salon') {
      if (settledRun.status !== 'completed') {
        transitionCaseWaiting(caseRecord, `run_${settledRun.status}`, { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason: `run_${settledRun.status}` };
      }
      if (actionEval?.action?.action === 'complete' && actionEval.action.implicit !== true) {
        transitionCaseWaiting(caseRecord, 'salon_completed', { expectedSegment: caseRecord.segment });
        return { action: 'waiting', reason: 'salon_completed' };
      }
      const idx = caseRecord.members.findIndex((m) => m.id === settledRun.memberId);
      const nextMember = caseRecord.members[(idx >= 0 ? idx + 1 : 0) % caseRecord.members.length];
      const latestBc = getLatestBroadcastPost(caseRecord);
      const publishedReplies = collectPublishedSalonReplies(caseRecord, {
        latestBc,
        latestReply: settledPost,
      });
      const prevRound = Number(triggerPost?.payload?.round ?? 1);
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: [nextMember.id],
        refPostId: settledPost?.id ?? null,
        payload: {
          independentReview: false,
          phase: 'salon_turn',
          round: prevRound + 1,
          ...(latestBc ? { gatherPostId: latestBc.id } : {}),
          ...(settledPost?.kind === 'reply' ? { prevReplyPostId: settledPost.id } : {}),
        },
      };
      const rsv = reserveRunsOrWait({
        caseRecord,
        triggerPost: solicitSpec,
        expectedSegment: caseRecord.segment,
        runs: [makeRunSpec({ caseRecord, triggerPost: solicitSpec, member: nextMember, phase: 'salon_turn', accessOverride: 'read' })],
      });
      if (!rsv.ok) {
        return { action: 'waiting', reason: rsv.reason };
      }
      return {
        action: 'launched_salon_turn',
        launchItems: [{
          caseRecord,
          run: rsv.reserved.runs[0],
          member: nextMember,
          triggerPost: rsv.reserved.triggerPost,
          replies: publishedReplies,
        }],
      };
    }

    // 兜底：非预期状态转 waiting
    if (settledRun.status !== 'completed') {
      transitionCaseWaiting(caseRecord, `run_${settledRun.status}`, { expectedSegment: caseRecord.segment });
      return { action: 'waiting', reason: `run_${settledRun.status}` };
    }
    return { action: 'noop' };
  }

  async function executePendingHandover({ caseRecord, run, evaluation }) {
    if (typeof isRunStopping === 'function' && isRunStopping(run.id)) {
      transitionCaseWaiting(caseRecord, 'stopped_during_handover', { expectedSegment: run.segment });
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
      });
    } catch (err) {
      const reason = err?.details?.reason || err?.code || 'handover_failed';
      transitionCaseWaiting(caseRecord, reason, { expectedSegment: run.segment });
      return { action: 'waiting', reason };
    }
    if (!res.ok) {
      transitionCaseWaiting(caseRecord, res.code || 'handover_rejected', { expectedSegment: run.segment });
      return { action: 'waiting', reason: res.code || 'handover_rejected' };
    }
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    const targetRun = res.runs[0];
    const targetMember = findCaseMember(fresh, targetRun.memberId);
    launchSingle(fresh, targetRun, targetMember, res.handoverPost, { workspaceInfo: res.workspaceInfo });
    return { action: 'launched_handover', handoverPost: res.handoverPost, run: targetRun };
  }

  return {
    advanceOnCaseStart,
    advanceOnResume,
    advanceAfterRunSettledSync,
    executePendingHandover,
  };
}
