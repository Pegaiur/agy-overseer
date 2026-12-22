// v4 MCP 等待查询模块：统一 IPC 读查询错误映射、回执结构校验、锁段失败收口与 advisories 清洗（Case 3 态映射到 WAIT_STATES）。
import {
  ACTIVE_CASE_STATES,
  CASE_STATES,
  ERROR_CODES,
  TERMINAL_CASE_STATES,
  sanitizeAdvisoryItem,
} from '../shared/contract.mjs';
import { isActiveRunStatus, isPlainObject, isTerminalRunStatus } from '../shared/primitives.mjs';
import { sanitizeCompactExit, sanitizeSafeRunIdList } from '../shared/protocol.mjs';
import { parseWaitId, remainingBudgetMs } from '../shared/wait.mjs';

const CASE_STATE_SET = new Set(CASE_STATES);
const ACTIVE_CASE_SET = new Set(ACTIVE_CASE_STATES);
const TERMINAL_CASE_SET = new Set(TERMINAL_CASE_STATES);

function isValidRunStatus(status) {
  return isActiveRunStatus(status) || isTerminalRunStatus(status);
}

function isValidCaseState(state) {
  return typeof state === 'string' && CASE_STATE_SET.has(state);
}

function classifyRunStatus(status) {
  if (isTerminalRunStatus(status)) return 'settled';
  if (isActiveRunStatus(status)) return 'pending';
  return 'error';
}

/**
 * 将 Case 3 态（running / waiting / closed）映射至等待协议 5 态（pending / awaiting_human / settled / error）。
 */
export function classifyCaseStatus(caseState) {
  if (caseState === 'waiting') return 'awaiting_human';
  if (TERMINAL_CASE_SET.has(caseState)) return 'settled';
  if (ACTIVE_CASE_SET.has(caseState)) return 'pending';
  return 'error';
}

function matchesCaseWaitId(waitId, caseId, segment) {
  const parsed = parseWaitId(waitId);
  return Boolean(parsed && parsed.caseId === caseId && parsed.segment === segment);
}

export function isWaitEntryDone(entry) {
  return entry.permanent === true || entry.lastState !== 'pending';
}

export function isUnlockedCaseEntry(entry) {
  return (
    entry.origKind === 'case' &&
    entry.targetSegment === null &&
    !entry.entryLockFailed &&
    !isWaitEntryDone(entry)
  );
}

export function buildErrorResult(kind, errorCode, reason, permanent = true) {
  return {
    ok: false,
    kind,
    state: 'error',
    permanent,
    errorCode: typeof errorCode === 'string' && errorCode.length > 0 ? errorCode : ERROR_CODES.SIDECAR_OFFLINE,
    reason: typeof reason === 'string' && reason.length > 0 ? reason : '查询目标状态失败，无法继续等待。',
  };
}

export function markEntryLockFailed(entry, errorCode = ERROR_CODES.SIDECAR_OFFLINE, reason = '未能锁定委托当前阶段。') {
  entry.entryLockFailed = true;
  entry.entryErrorCode = errorCode;
  entry.entryErrorReason = reason;
  entry.lastState = 'error';
  entry.permanent = true;
  return buildErrorResult('case', errorCode, reason, true);
}

function getCanonicalTargetKey(entry) {
  if (entry.resolvedKind === 'run' && typeof entry.runId === 'string' && entry.runId.length > 0) {
    return `run:${entry.runId}`;
  }
  if (
    entry.resolvedKind === 'case' &&
    typeof entry.caseId === 'string' &&
    entry.caseId.length > 0 &&
    Number.isSafeInteger(entry.targetSegment) &&
    entry.targetSegment >= 1
  ) {
    return `case:${entry.caseId}:s${entry.targetSegment}`;
  }
  return null;
}

export function invokeIpcCallWithMeta(ipc, req, opts) {
  if (typeof ipc.callWithMeta === 'function') {
    return ipc.callWithMeta(req, opts);
  }
  return Promise.resolve(ipc.call(req, opts)).then(
    (result) => ({ result, writeDispatched: true, aborted: false }),
    (err) => {
      throw err;
    },
  );
}

function isTransientIpcError(code) {
  return (
    code === ERROR_CODES.SIDECAR_OFFLINE ||
    code === ERROR_CODES.STALE_CONTROL ||
    code === ERROR_CODES.BUSY
  );
}

/**
 * 统一执行 IPC 只读查询并收口前后取消态、单调预算与错误映射。
 */
async function executeIpcReadQuery(
  entry,
  {
    ipc,
    actor,
    input,
    deadlineMs,
    nowMono,
    signal,
    isFinalVerify,
    errorKind,
    fallbackErrorMessage,
    isEntryLockAttempt = false,
  },
) {
  if (signal?.aborted) return { aborted: true };
  if (remainingBudgetMs(deadlineMs, nowMono()) <= 0) {
    if (isEntryLockAttempt) {
      markEntryLockFailed(entry, ERROR_CODES.SIDECAR_OFFLINE, '剩余预算已耗尽，未能锁定委托当前阶段。');
    }
    return { budgetExhausted: true };
  }

  const resWrap = await invokeIpcCallWithMeta(
    ipc,
    { actor, op: 'query', input },
    {
      deadlineMs,
      nowMono,
      signal,
      useCache: !isFinalVerify,
      suppressRetry: false,
      respectExternalAbort: true,
    },
  );
  if (signal?.aborted || resWrap.aborted) return { aborted: true };
  if (remainingBudgetMs(deadlineMs, nowMono()) <= 0) {
    if (isEntryLockAttempt) {
      markEntryLockFailed(entry, ERROR_CODES.SIDECAR_OFFLINE, '剩余预算已耗尽，未能锁定委托当前阶段。');
    }
    return { budgetExhausted: true };
  }

  const res = resWrap.result;
  if (!res?.ok) {
    const code = typeof res?.error?.code === 'string' && res.error.code.length > 0
      ? res.error.code
      : ERROR_CODES.SIDECAR_OFFLINE;
    const reason = typeof res?.error?.message === 'string' && res.error.message.length > 0
      ? res.error.message
      : fallbackErrorMessage;
    if (isEntryLockAttempt) {
      return markEntryLockFailed(entry, code, reason);
    }
    if (!isFinalVerify && isTransientIpcError(code)) {
      return { transient: true };
    }
    return buildErrorResult(errorKind, code, reason, !isTransientIpcError(code));
  }
  return { ok: true, data: res.data };
}

function parsePositiveSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/**
 * 纯回执结构校验器：供 runOverseerSubmitWait 初始回执与 resolveRequestQuery 权威回查共用。
 * mode: 'initial'（提交首包宽松校验）| 'lookup'（权威回查允许在途缺省终态）| 'final'（终态完整回执严格校验）。
 */
function validateReceiptPayload(
  receipt,
  {
    expectedRequestId,
    expectedKind = null,
    expectedRunId = null,
    expectedCaseId = null,
    expectedTargetSegment = null,
    mode = 'lookup',
  },
) {
  if (!isPlainObject(receipt)) {
    return { ok: false, reason: 'not_object' };
  }

  const isInitial = mode === 'initial';
  const isFinal = mode === 'final';
  const requestIdOk = isFinal
    ? typeof receipt.requestId === 'string' && receipt.requestId === expectedRequestId
    : receipt.requestId === undefined || receipt.requestId === expectedRequestId;
  if (!requestIdOk) {
    return { ok: false, reason: 'request_id_mismatch' };
  }

  const hasRunId = typeof receipt.runId === 'string' && receipt.runId.length > 0;
  const hasCaseId = typeof receipt.caseId === 'string' && receipt.caseId.length > 0;
  if (!hasRunId && !hasCaseId) {
    return { ok: false, reason: 'kind_ambiguous' };
  }

  // v4 dispatch 归一化为 single Case，回执同时携带 runId 与 caseId；按 expectedKind 或 runId 优先判定
  const targetKind =
    expectedKind === 'run'
      ? (hasRunId ? 'run' : null)
      : expectedKind === 'case'
        ? (hasCaseId ? 'case' : null)
        : (hasRunId ? 'run' : 'case');
  if (!targetKind) {
    return { ok: false, reason: 'kind_mismatch', ...(hasCaseId ? { caseId: receipt.caseId } : {}) };
  }

  if (targetKind === 'run') {
    if (expectedRunId !== null && receipt.runId !== expectedRunId) {
      return { ok: false, reason: 'run_id_mismatch' };
    }
    const validStatus = isValidRunStatus(receipt.status);
    if (isFinal) {
      if (receipt.status !== undefined && !validStatus) return { ok: false, reason: 'invalid_status' };
      if (!validStatus && receipt.accepted !== true) return { ok: false, reason: 'invalid_status' };
    } else if (!isInitial && receipt.status !== undefined && !validStatus) {
      return { ok: false, reason: 'invalid_status' };
    }
    if (
      !isInitial &&
      Object.hasOwn(receipt, 'threadId') &&
      receipt.threadId !== null &&
      typeof receipt.threadId !== 'string'
    ) {
      return { ok: false, reason: 'invalid_thread_id' };
    }
    return {
      ok: true,
      kind: 'run',
      runId: receipt.runId,
      ...(hasCaseId ? { caseId: receipt.caseId } : {}),
      status: validStatus ? receipt.status : null,
      canonicalKey: `run:${receipt.runId}`,
    };
  }

  if (expectedCaseId !== null && receipt.caseId !== expectedCaseId) {
    return { ok: false, reason: 'case_id_mismatch', caseId: receipt.caseId };
  }

  const hasExplicitReqSeg =
    Object.hasOwn(receipt, 'requestSegment') && receipt.requestSegment !== undefined;
  const reqSeg = hasExplicitReqSeg
    ? parsePositiveSafeInt(receipt.requestSegment)
    : receipt.accepted === true
      ? parsePositiveSafeInt(receipt.segment)
      : null;
  if (reqSeg === null) {
    return { ok: false, reason: 'missing_request_segment', caseId: receipt.caseId };
  }
  if (receipt.requestWaitId !== undefined && receipt.requestWaitId !== null) {
    if (
      typeof receipt.requestWaitId !== 'string' ||
      !matchesCaseWaitId(receipt.requestWaitId, receipt.caseId, reqSeg)
    ) {
      return { ok: false, reason: 'request_wait_id_mismatch', caseId: receipt.caseId };
    }
  }
  if (expectedTargetSegment !== null && reqSeg !== expectedTargetSegment) {
    return { ok: false, reason: 'target_segment_mismatch', caseId: receipt.caseId };
  }

  let curSeg = null;
  if (receipt.segment !== undefined && receipt.segment !== null) {
    const parsedCurSeg = parsePositiveSafeInt(receipt.segment);
    if (parsedCurSeg === null && !isInitial) {
      return { ok: false, reason: 'invalid_segment', caseId: receipt.caseId };
    }
    curSeg = parsedCurSeg;
  }

  if (!isInitial && receipt.waitId !== undefined && receipt.waitId !== null) {
    if (
      curSeg === null ||
      typeof receipt.waitId !== 'string' ||
      !matchesCaseWaitId(receipt.waitId, receipt.caseId, curSeg)
    ) {
      return { ok: false, reason: 'wait_id_mismatch', caseId: receipt.caseId };
    }
  }

  const validState = isValidCaseState(receipt.state);
  if (isFinal) {
    if (curSeg === null) return { ok: false, reason: 'invalid_segment', caseId: receipt.caseId };
    if (receipt.state !== undefined && !validState) return { ok: false, reason: 'invalid_state', caseId: receipt.caseId };
    if (!validState && receipt.accepted !== true) return { ok: false, reason: 'invalid_state', caseId: receipt.caseId };
  } else if (!isInitial && receipt.state !== undefined && !validState) {
    return { ok: false, reason: 'invalid_state', caseId: receipt.caseId };
  }

  return {
    ok: true,
    kind: 'case',
    caseId: receipt.caseId,
    targetSegment: reqSeg,
    currentSegment: curSeg,
    caseState: validState ? receipt.state : null,
    canonicalKey: `case:${receipt.caseId}:s${reqSeg}`,
  };
}

/**
 * 校验并归一 overseer_submit_wait 初始写回执字段。
 */
export function inspectInitialSubmitReceipt({ targetOp, innerInput, submittedReceipt }) {
  const receipt = isPlainObject(submittedReceipt) ? submittedReceipt : {};
  const expectedKind = targetOp === 'dispatch' ? 'run' : 'case';
  const expectedCaseId =
    targetOp !== 'dispatch' && innerInput.action === 'resume' && typeof innerInput.caseId === 'string'
      ? innerInput.caseId
      : null;

  const validated = validateReceiptPayload(receipt, {
    expectedRequestId: innerInput.requestId,
    expectedKind,
    expectedCaseId,
    mode: 'initial',
  });

  if (targetOp === 'dispatch') {
    if (!validated.ok) {
      return {
        origKind: 'request',
        expectedKind: 'run',
        resolvedKind: null,
        ref: innerInput.requestId,
        runId: null,
        caseId: null,
        targetSegment: null,
        targetWaitId: null,
        signalIds: new Set(),
        lastState: 'error',
        permanent: true,
        entryErrorCode: ERROR_CODES.INVALID_INPUT,
        entryErrorReason: `提交回执结构异常（${validated.reason}），请按 requestId 回查。`,
        initialReceiptError: true,
        needsWait: false,
      };
    }
    const initialState = validated.status
      ? classifyRunStatus(validated.status)
      : receipt.accepted === true
        ? 'pending'
        : 'error';
    return {
      origKind: 'request',
      expectedKind: 'run',
      resolvedKind: 'run',
      ref: innerInput.requestId,
      runId: validated.runId,
      caseId: validated.caseId ?? null,
      targetSegment: null,
      targetWaitId: null,
      signalIds: new Set([validated.runId]),
      lastState: initialState,
      permanent: initialState === 'settled' || initialState === 'error',
      needsWait: initialState === 'pending',
    };
  }

  if (!validated.ok) {
    const keepCaseId =
      validated.reason !== 'case_id_mismatch' &&
      validated.reason !== 'request_id_mismatch' &&
      typeof validated.caseId === 'string' &&
      validated.caseId.length > 0
        ? validated.caseId
        : null;
    return {
      origKind: 'request',
      expectedKind: 'case',
      resolvedKind: keepCaseId ? 'case' : null,
      ref: innerInput.requestId,
      runId: null,
      caseId: keepCaseId,
      targetSegment: null,
      targetWaitId: null,
      signalIds: new Set(),
      lastState: 'error',
      permanent: true,
      entryErrorCode: ERROR_CODES.INVALID_INPUT,
      entryErrorReason: `提交回执结构异常（${validated.reason}），请按 requestId 回查。`,
      initialReceiptError: true,
      needsWait: false,
    };
  }

  const reqWaitId = `${validated.caseId}.s${validated.targetSegment}`;
  const isSupersededAtStart =
    validated.currentSegment !== null && validated.currentSegment > validated.targetSegment;
  const initialState = isSupersededAtStart
    ? 'superseded'
    : validated.caseState
      ? classifyCaseStatus(validated.caseState)
      : receipt.accepted === true
        ? 'pending'
        : 'error';
  return {
    origKind: 'request',
    expectedKind: 'case',
    resolvedKind: 'case',
    ref: innerInput.requestId,
    runId: null,
    caseId: validated.caseId,
    targetSegment: validated.targetSegment,
    targetWaitId: reqWaitId,
    signalIds: new Set([reqWaitId]),
    lastState: initialState,
    permanent:
      initialState === 'settled' ||
      initialState === 'awaiting_human' ||
      initialState === 'superseded' ||
      initialState === 'error',
    needsWait: initialState === 'pending',
  };
}

export async function queryRunState(entry, { ipc, actor, deadlineMs, nowMono, signal, isFinalVerify }) {
  const read = await executeIpcReadQuery(entry, {
    ipc,
    actor,
    input: { view: 'status', runId: entry.runId },
    deadlineMs,
    nowMono,
    signal,
    isFinalVerify,
    errorKind: 'run',
    fallbackErrorMessage: '查询运行状态失败。',
  });
  if (!read.ok) return read;

  const data = read.data;
  if (!isPlainObject(data)) {
    return buildErrorResult('run', ERROR_CODES.INVALID_INPUT, '运行状态响应不是有效对象。');
  }
  if (typeof data.runId !== 'string' || data.runId !== entry.runId) {
    return buildErrorResult('run', ERROR_CODES.INVALID_INPUT, '运行状态响应 runId 不匹配。');
  }
  if (!isValidRunStatus(data.status)) {
    return buildErrorResult('run', ERROR_CODES.INVALID_INPUT, '运行状态响应包含未知 status。');
  }
  if (Object.hasOwn(data, 'threadId') && data.threadId !== null && typeof data.threadId !== 'string') {
    return buildErrorResult('run', ERROR_CODES.INVALID_INPUT, '运行状态响应 threadId 非法。');
  }

  const status = data.status;
  const state = classifyRunStatus(status);
  const hasOwnReason = Object.hasOwn(data, 'reason');
  const currentReason = hasOwnReason
    ? (typeof data.reason === 'string' && data.reason.length > 0 ? data.reason : null)
    : undefined;
  const summaryText =
    typeof data.activityText === 'string' && data.activityText.length > 0
      ? data.activityText
      : null;
  return {
    ok: true,
    kind: 'run',
    runId: data.runId,
    state,
    status,
    ...(Object.hasOwn(data, 'threadId') ? { threadId: data.threadId } : {}),
    ...(hasOwnReason ? { currentReason } : {}),
    summary: summaryText,
    reason: currentReason ?? null,
    permanent: state === 'settled' || state === 'error',
  };
}

export async function queryCaseState(entry, { ipc, actor, deadlineMs, nowMono, signal, isFinalVerify }) {
  if (signal?.aborted) return { aborted: true };
  if (entry.entryLockFailed) {
    return buildErrorResult('case', entry.entryErrorCode, entry.entryErrorReason, true);
  }

  const isEntryLockAttempt = !isFinalVerify && entry.origKind === 'case' && entry.targetSegment === null;
  const failRead = (code, reason) =>
    isEntryLockAttempt ? markEntryLockFailed(entry, code, reason) : buildErrorResult('case', code, reason, true);

  if (isFinalVerify && entry.targetSegment === null) {
    return buildErrorResult('case', ERROR_CODES.STALE_CONTROL, '省略段号的委托目标未能完成入口锁段。', true);
  }

  const read = await executeIpcReadQuery(entry, {
    ipc,
    actor,
    input: { view: 'case_status', caseId: entry.caseId },
    deadlineMs,
    nowMono,
    signal,
    isFinalVerify,
    errorKind: 'case',
    fallbackErrorMessage: '查询委托状态失败。',
    isEntryLockAttempt,
  });
  if (!read.ok) return read;

  const data = read.data;
  if (!isPlainObject(data)) {
    return failRead(ERROR_CODES.INVALID_INPUT, '委托状态响应不是有效对象。');
  }
  if (typeof data.caseId !== 'string' || data.caseId !== entry.caseId) {
    return failRead(ERROR_CODES.INVALID_INPUT, '委托状态响应 caseId 不匹配。');
  }
  const curSeg = parsePositiveSafeInt(data.segment);
  if (curSeg === null) {
    return failRead(ERROR_CODES.INVALID_INPUT, '委托状态响应缺少合法 segment。');
  }
  if (!isValidCaseState(data.state)) {
    return failRead(ERROR_CODES.INVALID_INPUT, '委托状态响应包含未知 state。');
  }
  if (data.waitId !== undefined && data.waitId !== null) {
    if (typeof data.waitId !== 'string' || !matchesCaseWaitId(data.waitId, entry.caseId, curSeg)) {
      return failRead(ERROR_CODES.INVALID_INPUT, '委托状态响应 waitId 与 segment 不匹配。');
    }
  }
  const curWaitId = typeof data.waitId === 'string' ? data.waitId : `${entry.caseId}.s${curSeg}`;

  if (entry.targetSegment === null) {
    entry.targetSegment = curSeg;
    entry.targetWaitId = `${entry.caseId}.s${curSeg}`;
    entry.signalIds.add(entry.targetWaitId);
  }

  const targetSeg = entry.targetSegment;
  const targetWaitId = `${entry.caseId}.s${targetSeg}`;
  const caseState = data.state;
  const hasOwnReason = Object.hasOwn(data, 'reason');
  const currentReason = hasOwnReason
    ? (typeof data.reason === 'string' && data.reason.length > 0 ? data.reason : null)
    : undefined;
  const unresolvedRunIds = Array.isArray(data.unresolvedRunIds)
    ? sanitizeSafeRunIdList(data.unresolvedRunIds)
    : null;
  const caseRefreshFields = {
    ...(hasOwnReason ? { currentReason } : {}),
    ...(typeof data.title === 'string' && data.title.length > 0 ? { title: data.title } : {}),
    ...(Number.isSafeInteger(data.revision) && data.revision >= 0 ? { revision: data.revision } : {}),
    ...(Number.isSafeInteger(data.remainingRuns) && data.remainingRuns >= 0 ? { remainingRuns: data.remainingRuns } : {}),
    ...(Object.hasOwn(data, 'currentV') ? { currentV: data.currentV } : {}),
    ...(Object.hasOwn(data, 'currentQ') ? { currentQ: data.currentQ } : {}),
    ...(typeof data.blindReviewPending === 'boolean' ? { blindReviewPending: data.blindReviewPending } : {}),
    ...(unresolvedRunIds !== null ? { unresolvedRunIds } : {}),
  };

  if (curSeg < targetSeg) {
    const reason = `目标委托阶段（${targetSeg}）尚未开始（当前阶段 ${curSeg}），禁止挂载未来阶段。`;
    entry.futureSegmentError = true;
    if (!entry.futureSegmentReason) {
      entry.futureSegmentReason = reason;
    }
    return {
      ok: true,
      kind: 'case',
      caseId: entry.caseId,
      state: 'error',
      caseState,
      targetSegment: targetSeg,
      targetWaitId,
      currentSegment: curSeg,
      waitId: curWaitId,
      errorCode: ERROR_CODES.INVALID_INPUT,
      reason,
      permanent: true,
      ...caseRefreshFields,
    };
  }

  if (curSeg > targetSeg) {
    return {
      ok: true,
      kind: 'case',
      caseId: entry.caseId,
      state: 'superseded',
      caseState,
      targetSegment: targetSeg,
      targetWaitId,
      currentSegment: curSeg,
      waitId: curWaitId,
      reason: `目标委托阶段（${targetSeg}）已被后续续跑取代（当前阶段 ${curSeg}），未伪造原阶段结算。`,
      permanent: true,
      ...caseRefreshFields,
    };
  }

  const waitState = classifyCaseStatus(caseState);
  const compactExit =
    waitState !== 'pending' && waitState !== 'error' && caseState !== 'running'
      ? sanitizeCompactExit(data.exit, { expectedSegment: targetSeg })
      : null;
  const rawSummary =
    typeof data.activityText === 'string' && data.activityText.length > 0
      ? data.activityText
      : data.blindReviewPending === true
        ? '独立盲审进行中（未公开前屏蔽正文与预览）'
        : null;
  const unresolvedNote =
    unresolvedRunIds && unresolvedRunIds.length > 0
      ? `未确认停稳：${unresolvedRunIds.join(', ')}`
      : null;
  const summary = rawSummary && unresolvedNote
    ? `${rawSummary}；${unresolvedNote}`
    : (rawSummary ?? unresolvedNote);

  return {
    ok: true,
    kind: 'case',
    caseId: entry.caseId,
    state: waitState,
    caseState,
    status: caseState,
    targetSegment: targetSeg,
    targetWaitId,
    currentSegment: curSeg,
    waitId: curWaitId,
    summary,
    reason: currentReason ?? null,
    ...(compactExit ? { exit: compactExit } : {}),
    permanent: waitState === 'settled' || waitState === 'awaiting_human' || waitState === 'error',
    ...caseRefreshFields,
  };
}

/**
 * 调用并校验 query(view:"request") 回执（无主体/项目白名单二次核验）。
 */
export async function resolveRequestQuery(
  entry,
  { ipc, actor, deadlineMs, nowMono, signal, isFinalVerify, requireCompleteReceipt = false },
) {
  const read = await executeIpcReadQuery(entry, {
    ipc,
    actor,
    input: { view: 'request', requestId: entry.ref },
    deadlineMs,
    nowMono,
    signal,
    isFinalVerify,
    errorKind: 'request',
    fallbackErrorMessage: '回查请求记录失败。',
  });
  if (!read.ok) return read;

  const receipt = read.data;
  const expectedKind = entry.expectedKind || entry.resolvedKind || null;

  const validated = validateReceiptPayload(receipt, {
    expectedRequestId: entry.ref,
    expectedKind,
    expectedRunId: entry.runId,
    expectedCaseId: entry.caseId,
    expectedTargetSegment: entry.targetSegment,
    mode: requireCompleteReceipt ? 'final' : 'lookup',
  });
  if (!validated.ok) {
    return buildErrorResult(
      'request',
      ERROR_CODES.INVALID_INPUT,
      `请求回执校验失败（${validated.reason}）。`,
      true,
    );
  }

  if (validated.kind === 'run') {
    entry.resolvedKind = 'run';
    entry.runId = validated.runId;
    entry.signalIds.add(validated.runId);
    return {
      ok: true,
      kind: 'run',
      runId: validated.runId,
      canonicalKey: validated.canonicalKey,
      receipt,
    };
  }

  entry.resolvedKind = 'case';
  entry.caseId = validated.caseId;
  if (entry.targetSegment === null) {
    entry.targetSegment = validated.targetSegment;
    entry.targetWaitId = `${validated.caseId}.s${validated.targetSegment}`;
    entry.signalIds.add(entry.targetWaitId);
  }
  return {
    ok: true,
    kind: 'case',
    caseId: validated.caseId,
    targetSegment: validated.targetSegment,
    currentSegment: validated.currentSegment,
    canonicalKey: validated.canonicalKey,
    receipt,
  };
}

export async function queryEntryState(entry, ctx, passCache = null) {
  const { signal, deadlineMs, nowMono } = ctx;
  if (signal?.aborted) return { aborted: true };
  if (remainingBudgetMs(deadlineMs, nowMono()) <= 0) return { budgetExhausted: true };

  if (entry.entryLockFailed) {
    return buildErrorResult('case', entry.entryErrorCode, entry.entryErrorReason, true);
  }
  if (entry.initialReceiptError) {
    return buildErrorResult(entry.origKind, entry.entryErrorCode, entry.entryErrorReason, true);
  }

  if (entry.origKind === 'request' && !entry.resolvedKind) {
    const resolved = await resolveRequestQuery(entry, ctx);
    if (resolved.aborted || resolved.budgetExhausted || resolved.transient || resolved.ok !== true) {
      return resolved;
    }
  }

  const canonicalKey = getCanonicalTargetKey(entry);
  if (canonicalKey && passCache?.has(canonicalKey)) {
    return passCache.get(canonicalKey);
  }

  let info;
  if (entry.resolvedKind === 'run' && entry.runId) {
    info = await queryRunState(entry, ctx);
  } else if (entry.resolvedKind === 'case' && entry.caseId) {
    info = await queryCaseState(entry, ctx);
  } else {
    info = buildErrorResult(entry.origKind, ERROR_CODES.INVALID_INPUT, '无法解析等待目标标识。', true);
  }

  const afterKey = getCanonicalTargetKey(entry);
  if (afterKey && passCache && !info.aborted && !info.budgetExhausted && !info.transient) {
    passCache.set(afterKey, info);
  }
  return info;
}

export function filterAdvisories(rawAdvisories) {
  if (!Array.isArray(rawAdvisories) || rawAdvisories.length === 0) {
    return undefined;
  }
  const filtered = [];
  for (const adv of rawAdvisories) {
    const clean = sanitizeAdvisoryItem(adv, null);
    if (!clean) continue;
    filtered.push(clean);
  }
  return filtered.length > 0 ? filtered : undefined;
}
