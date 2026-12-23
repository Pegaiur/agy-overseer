// 轮内直连 ask_peer 协调子模块（Sidecar 叶子层）：
// 负责临时 peerToken 签发/核验、waiter 生命周期、超时迟答归档、父子停止级联与 handlePeerAsk 受理。
// 通过 helpers 注入共享规则判定函数，杜绝与 peer.mjs 产生双向循环依赖。
import crypto from 'node:crypto';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  PEER_MAX_DEPTH,
  canAsk,
  checkPeerActionDepth,
} from '../shared/peer.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import { inheritTurnContext } from '../shared/protocol.mjs';
import { safeEqualUtf8 } from '../platform/fs-security.mjs';

export const DEFAULT_INLINE_PEER_TIMEOUT_MS = 90_000;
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
 * 可选轮内单工具 ask_peer 协调器底层工厂（由 peer.mjs#createPeerAskCoordinator 注入规则判定函数后对外导出）：
 * - 独立临时 peerToken（timingSafeEqual 核验）；
 * - 严禁进入父 Run 串行 runQueues：短事务登记 ask 帖与子 Run 后脱离父队列 Promise 竞速等待；
 * - 父 stop 立即中止等待并级联中断子 Run；超时迟答仅归档 reply 不推进委托。
 */
export function createInlinePeerAskCoordinator({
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
  helpers,
}) {
  const {
    isBlindReviewPairBlocked,
    checkInlinePeerStaticGate,
    checkInlinePeerDriverCaps,
    isMemberBusyInCase,
    findCaseMember,
    resolveRunPeerDepth,
    computeReviewBudgetFloor,
    resolveOriginTurnContext,
  } = helpers;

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
