// v4 MCP 等待闭环编排器：三层单调预算、watcher + 15s 慢速兜底、Case 段号 superseded、终返状态刷新与 512 KiB 降级。
import { ContractError, ERROR_CODES, extractContractErrorDetails } from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import {
  WAIT_MAX_ALIASES,
  WAIT_MAX_RESPONSE_BYTES,
  WAIT_SLOW_TICK_MS,
  buildNextWait,
  computeWaitBudgets,
  remainingBudgetMs,
} from '../shared/wait.mjs';
import {
  WAIT_TOO_LARGE_HINT,
  computeCounts,
  fitWaitResponseBudget,
  measureFullJsonRpcBytes,
} from './wait-budget.mjs';
import {
  buildErrorResult,
  filterAdvisories,
  inspectInitialSubmitReceipt,
  invokeIpcCallWithMeta,
  isUnlockedCaseEntry,
  isWaitEntryDone,
  markEntryLockFailed,
  queryCaseState,
  queryEntryState,
  queryRunState,
  resolveRequestQuery,
} from './wait-queries.mjs';

export { WAIT_TOO_LARGE_HINT, fitWaitResponseBudget, measureFullJsonRpcBytes };

const FUTURE_SEGMENT_ERROR_REASON = '目标委托阶段尚未开始，禁止挂载未来阶段或升级为 pending。';

function extractContractErrorInfo(err, fallbackReason) {
  return {
    errorCode:
      typeof err?.code === 'string' && err.code.length > 0
        ? err.code
        : ERROR_CODES.SIDECAR_OFFLINE,
    reason:
      typeof err?.message === 'string' && err.message.length > 0
        ? err.message
        : fallbackReason,
  };
}

function isAbortErrorForSignal(err, signal) {
  return Boolean(signal?.aborted && err?.name === 'AbortError');
}

function canAttachCaseExit(info) {
  return Boolean(
    info &&
    info.kind === 'case' &&
    info.state !== 'pending' &&
    info.state !== 'superseded' &&
    info.state !== 'error' &&
    info.caseState !== 'running' &&
    isPlainObject(info.exit),
  );
}

function makeErrorItem(entry, errorCode, reason) {
  return {
    ref: entry.ref,
    kind: entry.origKind,
    state: 'error',
    errorCode:
      typeof errorCode === 'string' && errorCode.length > 0
        ? errorCode
        : ERROR_CODES.SIDECAR_OFFLINE,
    ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
  };
}

function createEntryBase(fields) {
  return {
    ...fields,
    expectedKind: fields.expectedKind ?? null,
    signalIds: fields.signalIds ?? new Set(),
    lastState: fields.lastState ?? 'pending',
    permanent: Boolean(fields.permanent),
    futureSegmentError: false,
    futureSegmentReason: fields.futureSegmentReason ?? null,
    entryLockFailed: Boolean(fields.entryLockFailed),
    initialReceiptError: Boolean(fields.initialReceiptError),
    entryErrorCode: fields.entryErrorCode ?? null,
    entryErrorReason: fields.entryErrorReason ?? null,
    lastErrorCode: fields.lastErrorCode ?? null,
    lastErrorReason: fields.lastErrorReason ?? null,
  };
}

function buildEntryListFromWaitInput(parsed) {
  const entries = [];
  for (const t of parsed.targets || []) {
    if (t.kind === 'run') {
      entries.push(
        createEntryBase({
          origKind: 'run',
          resolvedKind: 'run',
          ref: t.runId,
          runId: t.runId,
          caseId: null,
          targetSegment: null,
          targetWaitId: null,
          signalIds: new Set([t.runId]),
        }),
      );
    } else if (t.kind === 'case') {
      const seg = Number.isSafeInteger(t.segment) && t.segment >= 1 ? t.segment : null;
      const waitId = seg !== null ? (t.waitId || `${t.caseId}.s${seg}`) : null;
      entries.push(
        createEntryBase({
          origKind: 'case',
          resolvedKind: 'case',
          ref: waitId ?? t.caseId,
          runId: null,
          caseId: t.caseId,
          targetSegment: seg,
          targetWaitId: waitId,
          signalIds: waitId ? new Set([waitId]) : new Set(),
        }),
      );
    }
  }
  for (const reqId of parsed.requestIds || []) {
    entries.push(
      createEntryBase({
        origKind: 'request',
        resolvedKind: null,
        ref: reqId,
        runId: null,
        caseId: null,
        targetSegment: null,
        targetWaitId: null,
      }),
    );
  }
  return entries;
}

function collectAllSignalIds(entries) {
  const out = new Set();
  for (const entry of entries) {
    for (const id of entry.signalIds) {
      out.add(id);
    }
  }
  return out;
}

function applyCheckResultToEntry(entry, info) {
  if (!info || info.transient || info.aborted || info.budgetExhausted) {
    return;
  }
  if (entry.futureSegmentError) {
    entry.lastState = 'error';
    entry.permanent = true;
    if (
      !entry.futureSegmentReason &&
      info.state === 'error' &&
      info.errorCode === ERROR_CODES.INVALID_INPUT &&
      typeof info.reason === 'string' &&
      info.reason.length > 0
    ) {
      entry.futureSegmentReason = info.reason;
    }
    return;
  }
  if (info.ok === false) {
    entry.lastState = 'error';
    entry.permanent = Boolean(info.permanent);
    entry.lastErrorCode = info.errorCode ?? ERROR_CODES.SIDECAR_OFFLINE;
    entry.lastErrorReason = info.reason ?? null;
    return;
  }
  entry.lastState = info.state;
  entry.permanent = Boolean(info.permanent);
  if (info.state === 'error') {
    entry.lastErrorCode = info.errorCode ?? entry.lastErrorCode;
    entry.lastErrorReason = info.reason ?? entry.lastErrorReason;
  }
}

function areEntriesSatisfied(entries, mode) {
  if (mode === 'all') {
    return entries.every(isWaitEntryDone);
  }
  if (entries.some(isUnlockedCaseEntry)) {
    return false;
  }
  return entries.some(isWaitEntryDone);
}

async function waitForEntriesLoop({
  entries,
  mode,
  ipc,
  actor,
  waitHub,
  waitDeadlineMs,
  slowTickMs,
  nowMono,
  signal,
}) {
  let done = false;
  let timedOut = false;
  let cancelled = false;
  let checkInFlight = false;
  let dirty = false;
  let tickTimer = null;
  let resolveDone;
  let rejectDone;
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  function clearTick() {
    if (tickTimer !== null) {
      clearTimeout(tickTimer);
      tickTimer = null;
    }
  }

  function finish(reason) {
    if (done) return;
    done = true;
    clearTick();
    if (reason === 'cancelled') cancelled = true;
    if (reason === 'timeout') timedOut = true;
    resolveDone();
  }

  function failLoop(err) {
    if (done) return;
    done = true;
    clearTick();
    rejectDone(err);
  }

  function scheduleTick() {
    clearTick();
    if (done) return;
    if (signal?.aborted) {
      finish('cancelled');
      return;
    }
    const rem = remainingBudgetMs(waitDeadlineMs, nowMono());
    if (rem <= 0) {
      finish('timeout');
      return;
    }
    const delayMs = Math.min(slowTickMs, rem);
    tickTimer = setTimeout(() => {
      tickTimer = null;
      waitHub?.ensureWatcher?.();
      void triggerCheck().catch(failLoop);
    }, delayMs);
    tickTimer.unref?.();
  }

  async function runAuthoritativeCheck() {
    const passCache = new Map();
    const unlocked = entries.filter(isUnlockedCaseEntry);
    const orderedEntries =
      unlocked.length > 0
        ? [...unlocked, ...entries.filter((e) => !isUnlockedCaseEntry(e))]
        : entries;

    for (const entry of orderedEntries) {
      if (done) return;
      if (signal?.aborted) {
        finish('cancelled');
        return;
      }
      if (remainingBudgetMs(waitDeadlineMs, nowMono()) <= 0) {
        finish('timeout');
        return;
      }
      if (isWaitEntryDone(entry)) continue;

      let info;
      try {
        info = await queryEntryState(
          entry,
          {
            ipc,
            actor,
            deadlineMs: waitDeadlineMs,
            nowMono,
            signal,
            isFinalVerify: false,
          },
          passCache,
        );
      } catch (err) {
        if (isAbortErrorForSignal(err, signal)) {
          finish('cancelled');
          return;
        }
        if (!(err instanceof ContractError)) {
          throw err;
        }
        if (signal?.aborted) {
          finish('cancelled');
          return;
        }
        if (remainingBudgetMs(waitDeadlineMs, nowMono()) <= 0) {
          finish('timeout');
          return;
        }
        const { errorCode, reason } = extractContractErrorInfo(err, '查询目标状态失败。');
        info = isUnlockedCaseEntry(entry)
          ? markEntryLockFailed(entry, errorCode, reason)
          : buildErrorResult(entry.origKind, errorCode, reason, true);
      }

      if (info.aborted || signal?.aborted) {
        finish('cancelled');
        return;
      }
      if (info.budgetExhausted || remainingBudgetMs(waitDeadlineMs, nowMono()) <= 0) {
        finish('timeout');
        return;
      }
      applyCheckResultToEntry(entry, info);
      if (areEntriesSatisfied(entries, mode)) {
        finish('satisfied');
        return;
      }
    }
  }

  async function triggerCheck() {
    if (done) return;
    if (signal?.aborted) {
      finish('cancelled');
      return;
    }
    if (remainingBudgetMs(waitDeadlineMs, nowMono()) <= 0) {
      finish('timeout');
      return;
    }
    if (checkInFlight) {
      dirty = true;
      return;
    }
    do {
      dirty = false;
      checkInFlight = true;
      try {
        await runAuthoritativeCheck();
      } catch (err) {
        if (isAbortErrorForSignal(err, signal)) {
          finish('cancelled');
        } else {
          failLoop(err);
        }
      } finally {
        checkInFlight = false;
      }
    } while (!done && dirty && !signal?.aborted && remainingBudgetMs(waitDeadlineMs, nowMono()) > 0);

    if (!done) {
      scheduleTick();
    }
  }

  const onAbort = () => finish('cancelled');
  if (signal) {
    if (signal.aborted) {
      return { timedOut: false, cancelled: true };
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const subscription = waitHub
    ? waitHub.subscribe({
        getSignalIds: () => collectAllSignalIds(entries),
        onEvent: () => {
          void triggerCheck().catch(failLoop);
        },
      })
    : null;

  try {
    if (!areEntriesSatisfied(entries, mode)) {
      await triggerCheck();
    } else {
      finish('satisfied');
    }
    await donePromise;
    return { timedOut, cancelled };
  } finally {
    clearTick();
    subscription?.unsubscribe?.();
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function makeAliasEntry(entry, canonicalKey, info) {
  if (info.kind === 'run') {
    return {
      ref: entry.ref,
      targetKey: canonicalKey,
      runId: info.runId,
    };
  }
  return {
    ref: entry.ref,
    targetKey: canonicalKey,
    caseId: info.caseId,
    waitId: `${info.caseId}.s${info.targetSegment}`,
    segment: info.targetSegment,
  };
}

function buildWaitItem(entry, info, futureSegmentError, futureSegmentReason = null) {
  const hasUnresolved = Array.isArray(info.unresolvedRunIds) && info.unresolvedRunIds.length > 0;
  if (futureSegmentError) {
    const isCurrentFutureSegErr =
      info.kind === 'case' &&
      info.state === 'error' &&
      info.errorCode === ERROR_CODES.INVALID_INPUT &&
      typeof info.reason === 'string' &&
      info.reason.length > 0;
    const reason = isCurrentFutureSegErr
      ? info.reason
      : typeof futureSegmentReason === 'string' && futureSegmentReason.length > 0
        ? futureSegmentReason
        : FUTURE_SEGMENT_ERROR_REASON;
    return {
      ref: entry.ref,
      kind: 'case',
      state: 'error',
      ...(info.caseState ? { caseState: info.caseState } : {}),
      targetSegment: info.targetSegment,
      ...(info.currentSegment !== undefined ? { currentSegment: info.currentSegment } : {}),
      waitId: `${info.caseId}.s${info.targetSegment}`,
      errorCode: ERROR_CODES.INVALID_INPUT,
      reason,
      ...(hasUnresolved ? { unresolvedRunIds: info.unresolvedRunIds } : {}),
    };
  }

  if (info.kind === 'case' && info.state === 'superseded') {
    return {
      ref: entry.ref,
      kind: 'case',
      state: 'superseded',
      ...(info.caseState ? { caseState: info.caseState } : {}),
      targetSegment: info.targetSegment,
      currentSegment: info.currentSegment,
      waitId: `${info.caseId}.s${info.targetSegment}`,
      ...(info.reason ? { reason: info.reason } : {}),
      ...(hasUnresolved ? { unresolvedRunIds: info.unresolvedRunIds } : {}),
    };
  }

  const canAttachExit = canAttachCaseExit(info);

  return {
    ref: entry.ref,
    kind: info.kind || entry.origKind,
    state: info.state,
    ...(info.status ? { status: info.status } : {}),
    ...(info.caseState ? { caseState: info.caseState } : {}),
    ...(info.targetSegment !== undefined ? { targetSegment: info.targetSegment } : {}),
    ...(info.currentSegment !== undefined ? { currentSegment: info.currentSegment } : {}),
    ...(info.waitId ? { waitId: info.waitId } : {}),
    ...(info.summary ? { summary: info.summary } : {}),
    ...(info.reason ? { reason: info.reason } : {}),
    ...(info.errorCode ? { errorCode: info.errorCode } : {}),
    ...(canAttachExit ? { exit: info.exit } : {}),
    ...(hasUnresolved ? { unresolvedRunIds: info.unresolvedRunIds } : {}),
  };
}

function buildAuthoritativeSubmitReceipt(freshReceipt, verifiedInfo) {
  const cleanReceipt = {};
  for (const [k, v] of Object.entries(freshReceipt)) {
    if (k !== 'advisories') cleanReceipt[k] = v;
  }

  if (verifiedInfo.kind === 'run') {
    if (verifiedInfo.status) {
      cleanReceipt.status = verifiedInfo.status;
    }
    if (Object.hasOwn(verifiedInfo, 'currentReason')) {
      if (verifiedInfo.currentReason === null) {
        delete cleanReceipt.reason;
      } else {
        cleanReceipt.reason = verifiedInfo.currentReason;
      }
    }
    if (verifiedInfo.threadId !== undefined) {
      cleanReceipt.threadId = verifiedInfo.threadId;
    }
  } else if (verifiedInfo.kind === 'case') {
    cleanReceipt.requestSegment = verifiedInfo.targetSegment;
    cleanReceipt.requestWaitId = `${verifiedInfo.caseId}.s${verifiedInfo.targetSegment}`;
    if (Number.isSafeInteger(verifiedInfo.currentSegment) && verifiedInfo.currentSegment >= 1) {
      cleanReceipt.segment = verifiedInfo.currentSegment;
    }
    if (typeof verifiedInfo.waitId === 'string' && verifiedInfo.waitId.length > 0) {
      cleanReceipt.waitId = verifiedInfo.waitId;
    }
    if (verifiedInfo.caseState) {
      cleanReceipt.state = verifiedInfo.caseState;
    }
    if (Object.hasOwn(verifiedInfo, 'currentReason')) {
      if (verifiedInfo.currentReason === null) {
        delete cleanReceipt.reason;
      } else {
        cleanReceipt.reason = verifiedInfo.currentReason;
      }
    } else if (verifiedInfo.state === 'superseded') {
      delete cleanReceipt.reason;
    }
    if (verifiedInfo.title !== undefined) {
      cleanReceipt.title = verifiedInfo.title;
    }
    if (verifiedInfo.revision !== undefined) {
      cleanReceipt.revision = verifiedInfo.revision;
    }
    if (verifiedInfo.remainingRuns !== undefined) {
      cleanReceipt.remainingRuns = verifiedInfo.remainingRuns;
    }
    if (Object.hasOwn(verifiedInfo, 'currentV')) {
      if (verifiedInfo.currentV === null) delete cleanReceipt.currentV;
      else cleanReceipt.currentV = verifiedInfo.currentV;
    }
    if (Object.hasOwn(verifiedInfo, 'currentQ')) {
      if (verifiedInfo.currentQ === null) delete cleanReceipt.currentQ;
      else cleanReceipt.currentQ = verifiedInfo.currentQ;
    }
    if (typeof verifiedInfo.blindReviewPending === 'boolean') {
      cleanReceipt.blindReviewPending = verifiedInfo.blindReviewPending;
    }
    if (Array.isArray(verifiedInfo.unresolvedRunIds)) {
      cleanReceipt.unresolvedRunIds = verifiedInfo.unresolvedRunIds;
    }
    if (canAttachCaseExit(verifiedInfo)) {
      cleanReceipt.exit = verifiedInfo.exit;
    } else {
      delete cleanReceipt.exit;
    }
  }

  const minimalReceipt = {
    ...(typeof cleanReceipt.requestId === 'string' ? { requestId: cleanReceipt.requestId } : {}),
    ...(typeof cleanReceipt.runId === 'string' ? { runId: cleanReceipt.runId } : {}),
    ...(typeof cleanReceipt.caseId === 'string' ? { caseId: cleanReceipt.caseId } : {}),
    ...(Number.isSafeInteger(cleanReceipt.requestSegment) ? { requestSegment: cleanReceipt.requestSegment } : {}),
    ...(typeof cleanReceipt.requestWaitId === 'string' ? { requestWaitId: cleanReceipt.requestWaitId } : {}),
    ...(Number.isSafeInteger(cleanReceipt.segment) ? { segment: cleanReceipt.segment } : {}),
    ...(typeof cleanReceipt.waitId === 'string' ? { waitId: cleanReceipt.waitId } : {}),
    ...(typeof cleanReceipt.state === 'string' ? { state: cleanReceipt.state } : {}),
    ...(typeof cleanReceipt.status === 'string' ? { status: cleanReceipt.status } : {}),
  };

  return { outputReceipt: cleanReceipt, minimalReceipt };
}

async function performFinalRefreshAndBuild({
  toolName,
  mode,
  timeoutSec,
  timedOut,
  entries,
  actor,
  submittedRequestId = null,
  rawAdvisories = undefined,
  ipc,
  finalVerifyDeadlineMs,
  nowMono,
  signal,
  rpcId,
  maxResponseBytes,
}) {
  if (signal?.aborted) {
    return { suppressed: true };
  }

  const isSubmitWait = toolName === 'overseer_submit_wait';
  const orderedSlots = [];
  const groups = new Map();

  for (const entry of entries) {
    if (signal?.aborted) {
      return { suppressed: true };
    }

    if (entry.entryLockFailed) {
      orderedSlots.push({
        type: 'error',
        entry,
        errorCode: entry.entryErrorCode || ERROR_CODES.SIDECAR_OFFLINE,
        reason: entry.entryErrorReason || '未能锁定委托当前阶段。',
      });
      continue;
    }
    if (entry.initialReceiptError) {
      orderedSlots.push({
        type: 'error',
        entry,
        errorCode: entry.entryErrorCode || ERROR_CODES.INVALID_INPUT,
        reason: entry.entryErrorReason || '提交回执结构异常。',
      });
      continue;
    }
    if (remainingBudgetMs(finalVerifyDeadlineMs, nowMono()) <= 0) {
      orderedSlots.push({
        type: 'error',
        entry,
        errorCode: entry.lastErrorCode || ERROR_CODES.SIDECAR_OFFLINE,
        reason: entry.lastErrorReason || '等待终态查询预算已耗尽，请稍后刷新核对。',
      });
      continue;
    }

    let requestResolved = null;
    let canonicalKey = null;

    if (entry.origKind === 'request') {
      try {
        requestResolved = await resolveRequestQuery(entry, {
          ipc,
          actor,
          deadlineMs: finalVerifyDeadlineMs,
          nowMono,
          signal,
          isFinalVerify: true,
          requireCompleteReceipt: isSubmitWait,
        });
      } catch (err) {
        if (isAbortErrorForSignal(err, signal)) return { suppressed: true };
        if (!(err instanceof ContractError)) throw err;
        if (signal?.aborted) return { suppressed: true };
        const { errorCode, reason } = extractContractErrorInfo(err, '回查请求记录失败。');
        orderedSlots.push({ type: 'error', entry, errorCode, reason });
        continue;
      }
      if (requestResolved.aborted || signal?.aborted) {
        return { suppressed: true };
      }
      if (requestResolved.budgetExhausted || remainingBudgetMs(finalVerifyDeadlineMs, nowMono()) <= 0) {
        orderedSlots.push({
          type: 'error',
          entry,
          errorCode: ERROR_CODES.SIDECAR_OFFLINE,
          reason: '回查请求记录超出等待预算。',
        });
        continue;
      }
      if (requestResolved.ok !== true) {
        orderedSlots.push({
          type: 'error',
          entry,
          errorCode: requestResolved.errorCode,
          reason: requestResolved.reason,
        });
        continue;
      }
      canonicalKey = requestResolved.canonicalKey;
    } else if (entry.origKind === 'run' && entry.runId) {
      canonicalKey = `run:${entry.runId}`;
    } else if (entry.origKind === 'case' && entry.caseId && entry.targetSegment !== null) {
      canonicalKey = `case:${entry.caseId}:s${entry.targetSegment}`;
    } else {
      orderedSlots.push({
        type: 'error',
        entry,
        errorCode: ERROR_CODES.STALE_CONTROL,
        reason: '未能锁定委托当前阶段。',
      });
      continue;
    }

    let group = groups.get(canonicalKey);
    if (!group) {
      group = {
        canonicalKey,
        primaryEntry: entry,
        entries: [],
        requestEntries: [],
        futureSegmentError: false,
        futureSegmentReason: null,
      };
      groups.set(canonicalKey, group);
      orderedSlots.push({ type: 'group', canonicalKey });
    }
    group.entries.push(entry);
    if (requestResolved) {
      group.requestEntries.push({ entry, requestResolved });
    }
    if (entry.futureSegmentError) {
      group.futureSegmentError = true;
      if (
        !group.futureSegmentReason &&
        typeof entry.futureSegmentReason === 'string' &&
        entry.futureSegmentReason.length > 0
      ) {
        group.futureSegmentReason = entry.futureSegmentReason;
      }
    }
  }

  const items = [];
  const aliases = [];
  const seenAliases = new Set();
  const nextWaitByKey = new Map();

  let hasFinalReceipt = false;
  let finalFreshReceipt = null;
  let finalInfo = null;

  function appendAlias(entry, canonicalKey, info) {
    if (aliases.length >= WAIT_MAX_ALIASES) return;
    const dedupeKey = `${entry.ref}\0${canonicalKey}`;
    if (seenAliases.has(dedupeKey)) return;
    seenAliases.add(dedupeKey);
    aliases.push(makeAliasEntry(entry, canonicalKey, info));
  }

  function pushGroupError(group, errorCode, reason) {
    for (const grpEntry of group.entries) {
      items.push(makeErrorItem(grpEntry, errorCode, reason));
    }
  }

  for (const slot of orderedSlots) {
    if (signal?.aborted) {
      return { suppressed: true };
    }
    if (slot.type === 'error') {
      items.push(makeErrorItem(slot.entry, slot.errorCode, slot.reason));
      continue;
    }

    const group = groups.get(slot.canonicalKey);
    const primary = group.primaryEntry;
    if (remainingBudgetMs(finalVerifyDeadlineMs, nowMono()) <= 0) {
      pushGroupError(
        group,
        primary.lastErrorCode || ERROR_CODES.SIDECAR_OFFLINE,
        primary.lastErrorReason || '等待终态查询预算已耗尽，请稍后刷新核对。',
      );
      continue;
    }

    let info;
    try {
      info =
        primary.resolvedKind === 'run' && primary.runId
          ? await queryRunState(primary, {
              ipc,
              actor,
              deadlineMs: finalVerifyDeadlineMs,
              nowMono,
              signal,
              isFinalVerify: true,
            })
          : primary.resolvedKind === 'case' && primary.caseId
            ? await queryCaseState(primary, {
                ipc,
                actor,
                deadlineMs: finalVerifyDeadlineMs,
                nowMono,
                signal,
                isFinalVerify: true,
              })
            : buildErrorResult(primary.origKind, ERROR_CODES.INVALID_INPUT, '无法解析等待目标标识。', true);
    } catch (err) {
      if (isAbortErrorForSignal(err, signal)) return { suppressed: true };
      if (!(err instanceof ContractError)) throw err;
      if (signal?.aborted) return { suppressed: true };
      const { errorCode, reason } = extractContractErrorInfo(err, '查询目标最终状态失败。');
      pushGroupError(group, errorCode, reason);
      continue;
    }

    if (info.aborted || signal?.aborted) {
      return { suppressed: true };
    }
    if (info.budgetExhausted || remainingBudgetMs(finalVerifyDeadlineMs, nowMono()) <= 0) {
      pushGroupError(group, ERROR_CODES.SIDECAR_OFFLINE, '查询目标最终状态超出等待预算。');
      continue;
    }
    if (info.ok !== true) {
      pushGroupError(group, info.errorCode, info.reason);
      continue;
    }

    let consistent = true;
    for (const { requestResolved } of group.requestEntries) {
      if (requestResolved.kind !== info.kind) {
        consistent = false;
        break;
      }
      if (requestResolved.kind === 'run' && requestResolved.runId !== info.runId) {
        consistent = false;
        break;
      }
      if (
        requestResolved.kind === 'case' &&
        (requestResolved.caseId !== info.caseId ||
          requestResolved.targetSegment !== info.targetSegment ||
          (requestResolved.currentSegment !== null && info.currentSegment < requestResolved.currentSegment))
      ) {
        consistent = false;
        break;
      }
    }
    if (!consistent) {
      pushGroupError(group, ERROR_CODES.STALE_CONTROL, '请求回执与最新状态不一致，请刷新核对。');
      continue;
    }

    if (signal?.aborted) {
      return { suppressed: true };
    }
    if (remainingBudgetMs(finalVerifyDeadlineMs, nowMono()) <= 0) {
      pushGroupError(group, ERROR_CODES.SIDECAR_OFFLINE, '等待终态查询预算已耗尽，请稍后刷新核对。');
      continue;
    }

    const isFutureSegErr = Boolean(
      group.futureSegmentError ||
        (info.kind === 'case' && info.state === 'error' && info.errorCode === ERROR_CODES.INVALID_INPUT),
    );
    const item = buildWaitItem(primary, info, isFutureSegErr, group.futureSegmentReason);
    items.push(item);
    for (const grpEntry of group.entries) {
      appendAlias(grpEntry, group.canonicalKey, info);
    }

    if (item.state === 'pending' && !isFutureSegErr) {
      if (info.kind === 'run' && info.runId) {
        nextWaitByKey.set(group.canonicalKey, {
          state: 'pending',
          nextKind: 'run',
          runId: info.runId,
        });
      } else if (
        info.kind === 'case' &&
        info.caseId &&
        Number.isSafeInteger(info.targetSegment) &&
        info.targetSegment >= 1
      ) {
        nextWaitByKey.set(group.canonicalKey, {
          state: 'pending',
          nextKind: 'case',
          caseId: info.caseId,
          targetSegment: info.targetSegment,
        });
      }
    }

    if (isSubmitWait && group.requestEntries.length > 0) {
      hasFinalReceipt = true;
      finalFreshReceipt = group.requestEntries[0].requestResolved.receipt;
      finalInfo = info;
    }
  }

  let outputReceipt;
  let minimalReceipt = null;
  let filteredAdvisories;

  if (isSubmitWait && hasFinalReceipt && finalFreshReceipt && finalInfo) {
    const built = buildAuthoritativeSubmitReceipt(finalFreshReceipt, finalInfo);
    outputReceipt = built.outputReceipt;
    minimalReceipt = built.minimalReceipt;
    filteredAdvisories = filterAdvisories(rawAdvisories);
  }

  const nextWait = buildNextWait([...nextWaitByKey.values()], { mode, timeoutSec });
  const data = {
    tool: toolName,
    mode,
    timedOut,
    cancelled: false,
    items,
    aliases,
    counts: computeCounts(items),
    nextWait,
    ...(outputReceipt !== undefined ? { receipt: outputReceipt } : {}),
    ...(filteredAdvisories !== undefined ? { advisories: filteredAdvisories } : {}),
  };

  const payload = fitWaitResponseBudget({
    rpcId,
    payload: { ok: true, data },
    isSubmitWait,
    submittedRequestId,
    minimalReceipt,
    maxResponseBytes,
  });

  return { suppressed: false, payload };
}

/**
 * 执行 overseer_wait（只读、可取消、watcher + 15s 慢速兜底、终返状态刷新）。
 */
export async function runOverseerWait({
  input,
  actor,
  ipc,
  waitHub,
  entryMonoMs,
  nowMono = () => performance.now(),
  signal = null,
  rpcId = 0,
  slowTickMs = WAIT_SLOW_TICK_MS,
  hardBudgetMs = undefined,
  finalVerifyGraceMs = undefined,
  maxResponseBytes = WAIT_MAX_RESPONSE_BYTES,
}) {
  if (signal?.aborted) {
    return { suppressed: true };
  }
  const budgets = computeWaitBudgets(entryMonoMs, input.timeoutSec, {
    ...(hardBudgetMs !== undefined ? { hardBudgetMs } : {}),
    ...(finalVerifyGraceMs !== undefined ? { finalVerifyGraceMs } : {}),
  });
  const entries = buildEntryListFromWaitInput(input);

  const waitOutcome = await waitForEntriesLoop({
    entries,
    mode: input.mode,
    ipc,
    actor,
    waitHub,
    waitDeadlineMs: budgets.waitDeadlineMs,
    slowTickMs,
    nowMono,
    signal,
  });
  if (waitOutcome.cancelled || signal?.aborted) {
    return { suppressed: true };
  }

  return performFinalRefreshAndBuild({
    toolName: 'overseer_wait',
    mode: input.mode,
    timeoutSec: input.timeoutSec,
    timedOut: waitOutcome.timedOut,
    entries,
    actor,
    ipc,
    finalVerifyDeadlineMs: budgets.finalVerifyDeadlineMs,
    nowMono,
    signal,
    rpcId,
    maxResponseBytes,
  });
}

/**
 * 执行 overseer_submit_wait：
 * - 写前复检取消态与预算；
 * - 写已发后隔离取消并有界等写返回，写返后若取消则不起新终核且抑制回包；
 * - 透传 sessionRoot 与 Sidecar 结构化错误字段（WORKSPACE_REQUIRED / WORKSPACE_AMBIGUOUS / BUSY 等）。
 */
export async function runOverseerSubmitWait({
  parsed,
  actor,
  ipc,
  sessionRoot = null,
  waitHub,
  entryMonoMs,
  nowMono = () => performance.now(),
  signal = null,
  rpcId = 0,
  slowTickMs = WAIT_SLOW_TICK_MS,
  hardBudgetMs = undefined,
  finalVerifyGraceMs = undefined,
  maxResponseBytes = WAIT_MAX_RESPONSE_BYTES,
}) {
  const { targetOp, innerInput, timeoutSec } = parsed;
  const budgets = computeWaitBudgets(entryMonoMs, timeoutSec, {
    ...(hardBudgetMs !== undefined ? { hardBudgetMs } : {}),
    ...(finalVerifyGraceMs !== undefined ? { finalVerifyGraceMs } : {}),
  });

  if (signal?.aborted) {
    return { suppressed: true };
  }
  if (remainingBudgetMs(budgets.waitDeadlineMs, nowMono()) <= 0) {
    return {
      suppressed: false,
      payload: {
        ok: false,
        error: {
          code: ERROR_CODES.SIDECAR_OFFLINE,
          message: '写前剩余等待预算已耗尽，未发起提交，可安全重试。',
          requestId: innerInput.requestId,
          next: 'refresh',
        },
      },
    };
  }

  const submitWrap = await invokeIpcCallWithMeta(
    ipc,
    {
      actor,
      op: targetOp,
      input: innerInput,
      ...(typeof sessionRoot === 'string' && sessionRoot.trim().length > 0
        ? { sessionRoot: sessionRoot.trim() }
        : {}),
    },
    {
      deadlineMs: budgets.waitDeadlineMs,
      nowMono,
      signal,
      useCache: false,
      suppressRetry: true,
      respectExternalAbort: false,
    },
  );

  if (!submitWrap.writeDispatched) {
    if (signal?.aborted || submitWrap.aborted) {
      return { suppressed: true };
    }
    const err = submitWrap.result?.error;
    return {
      suppressed: false,
      payload: {
        ok: false,
        error: {
          code: err?.code || ERROR_CODES.SIDECAR_OFFLINE,
          message: err?.message || '写前未发起提交，可安全重试。',
          ...(innerInput.requestId ? { requestId: innerInput.requestId } : {}),
          ...extractContractErrorDetails(err),
          next: err?.code === ERROR_CODES.SIDECAR_OFFLINE ? 'refresh' : (err?.next || 'refresh'),
        },
      },
    };
  }

  if (signal?.aborted) {
    return { suppressed: true };
  }

  if (!submitWrap.result?.ok) {
    return {
      suppressed: false,
      payload: submitWrap.result,
    };
  }

  const submittedReceipt = isPlainObject(submitWrap.result.data) ? submitWrap.result.data : {};
  const rawAdvisories = submittedReceipt.advisories;
  const { needsWait, ...entryFields } = inspectInitialSubmitReceipt({
    targetOp,
    innerInput,
    submittedReceipt,
  });
  const entry = createEntryBase(entryFields);

  let timedOut = false;
  if (needsWait) {
    const waitOutcome = await waitForEntriesLoop({
      entries: [entry],
      mode: 'any',
      ipc,
      actor,
      waitHub,
      waitDeadlineMs: budgets.waitDeadlineMs,
      slowTickMs,
      nowMono,
      signal,
    });
    if (waitOutcome.cancelled || signal?.aborted) {
      return { suppressed: true };
    }
    timedOut = waitOutcome.timedOut;
  }

  return performFinalRefreshAndBuild({
    toolName: 'overseer_submit_wait',
    mode: 'any',
    timeoutSec,
    timedOut,
    entries: [entry],
    actor,
    submittedRequestId: innerInput.requestId,
    rawAdvisories,
    ipc,
    finalVerifyDeadlineMs: budgets.finalVerifyDeadlineMs,
    nowMono,
    signal,
    rpcId,
    maxResponseBytes,
  });
}
