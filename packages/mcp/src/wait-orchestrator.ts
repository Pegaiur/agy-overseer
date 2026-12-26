// packages/mcp/src/wait-orchestrator.ts — 5 态 overseer_wait 编排器（并发入口锁段、全阶段截止线、.done 监听与强制权威终核）

import {
  ContractError,
  ERROR_CODES,
  isActiveRunStatus,
  isTerminalRunStatus,
  mapToPublicErrorCode,
  type CaseStatusSnapshotPort,
  type PublicErrorCode,
  type RequestSnapshotPort,
  type RunStatusSnapshotPort,
  type WaitAlias,
  type WaitItem,
  type WaitOutput,
  type WaitTarget,
} from '@ovsr/protocol';
import { InvalidParamsError } from './validation.ts';
import {
  DEFAULT_POLL_FALLBACK_MS,
  DeadlineExceededError,
  FINAL_VERIFY_GRACE_MS,
  HARD_DEADLINE_MS,
  MAX_DEDUPED_TARGETS,
  buildCompactExit,
  computeWaitCounts,
  createSignalDirectoryWatcher,
  dedupeStrings,
  isWaitSatisfied,
  runWithDeadline,
  validateWaitInput,
  type ValidatedWaitInput,
} from './wait-validate.ts';

export { validateWaitInput, type ValidatedWaitInput } from './wait-validate.ts';

type RunStatusWithOriginal = RunStatusSnapshotPort & {
  readonly originalStatus?: string | null;
  readonly originalReason?: string | null;
};

const SYMBOLIC_REASON_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * 仅为可见且未释放 unknown Run 生成精简短原因码链（如 descendants_unverified（原：blocked/interaction_unavailable））。
 * 严禁透传长 diagnosticMessage 或自由文本停止备注（仅允许有限长度符号原因码）；盲审隐藏态恒返回 undefined。
 */
export function formatUnresolvedUnknownSummary(
  run: RunStatusSnapshotPort,
  isBlindHidden: boolean,
): string | undefined {
  if (isBlindHidden || run.status !== 'unknown' || !run.isUnresolvedUnknown) {
    return undefined;
  }
  const extra = run as RunStatusWithOriginal;
  const origStatus =
    typeof extra.originalStatus === 'string' && SYMBOLIC_REASON_CODE_RE.test(extra.originalStatus.trim())
      ? extra.originalStatus.trim()
      : undefined;
  const rawReason = typeof extra.originalReason === 'string' ? extra.originalReason.trim() : '';
  const origReason = SYMBOLIC_REASON_CODE_RE.test(rawReason) ? rawReason : undefined;
  if (!origStatus && !origReason) {
    return undefined;
  }
  const originPart =
    origStatus && origReason ? `${origStatus}/${origReason}` : (origStatus ?? origReason!);
  const head =
    typeof run.reason === 'string' && run.reason.trim().length > 0 ? run.reason.trim() : 'unknown';
  return `${head}（原：${originPart}）`;
}

export interface WaitQueryBackend {
  queryRequest(requestId: string): Promise<RequestSnapshotPort | null>;
  queryRunStatus(runId: string): Promise<RunStatusSnapshotPort | null>;
  queryCaseStatus(caseId: string): Promise<CaseStatusSnapshotPort | null>;
}

export interface WaitOrchestratorOptions {
  readonly backend: WaitQueryBackend;
  readonly signalsDir?: string;
  readonly pollFallbackMs?: number;
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
}

/** 外部取消信号触发：立即停止等待并由 MCP 层抑制回包。 */
export class WaitCancelledError extends Error {
  constructor() {
    super('overseer_wait 已收到外部取消信号。');
    this.name = 'WaitCancelledError';
  }
}

interface TrackedTarget {
  readonly key: string;
  readonly ref: string;
  readonly kind: 'run' | 'case';
  readonly runId?: string;
  readonly caseId?: string;
  targetSegment?: number;
  targetWaitId?: string;
  needsSegmentLock: boolean;
  lockedError?: { readonly code: PublicErrorCode; readonly reason: string };
}

function toPublicErrorCode(err: unknown): PublicErrorCode {
  if (err instanceof DeadlineExceededError) {
    return ERROR_CODES.SIDECAR_OFFLINE;
  }
  if (err instanceof ContractError) {
    return mapToPublicErrorCode(err.code);
  }
  return ERROR_CODES.INTERNAL_ERROR;
}

function buildNextWait(
  tracked: readonly TrackedTarget[],
  items: readonly WaitItem[],
): WaitOutput['nextWait'] {
  const pendingTargets: WaitTarget[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.state !== 'pending') continue;
    const t = tracked[i]!;
    if (t.kind === 'run' && t.runId) {
      pendingTargets.push({ kind: 'run', runId: t.runId });
    } else if (t.kind === 'case' && t.caseId) {
      pendingTargets.push({
        kind: 'case',
        caseId: t.caseId,
        ...(t.targetSegment !== undefined ? { segment: t.targetSegment } : {}),
        ...(t.targetWaitId !== undefined ? { waitId: t.targetWaitId } : {}),
      });
    }
  }
  return pendingTargets.length > 0 ? { targets: pendingTargets } : null;
}

function makeLockedErrorItem(t: TrackedTarget): WaitItem {
  return {
    ref: t.targetWaitId ?? t.ref,
    kind: t.kind,
    state: 'error',
    ...(t.runId ? { runId: t.runId } : {}),
    ...(t.caseId ? { caseId: t.caseId } : {}),
    ...(t.targetSegment !== undefined ? { segment: t.targetSegment } : {}),
    ...(t.targetWaitId ? { waitId: t.targetWaitId } : {}),
    errorCode: t.lockedError!.code,
    reason: t.lockedError!.reason,
  };
}

export async function runWaitOrchestrator(
  rawInput: unknown,
  options: WaitOrchestratorOptions,
): Promise<WaitOutput> {
  const input: ValidatedWaitInput = validateWaitInput(rawInput);
  const nowMs = options.nowMs ?? (() => performance.now());
  const pollFallbackMs = options.pollFallbackMs ?? DEFAULT_POLL_FALLBACK_MS;

  const startMs = nowMs();
  const waitDeadline = startMs + input.timeoutSec * 1000;
  const hardDeadline = startMs + HARD_DEADLINE_MS;
  const finalVerifyDeadline = Math.min(waitDeadline + FINAL_VERIFY_GRACE_MS, hardDeadline);

  const trackedByKey = new Map<string, TrackedTarget>();
  const trackedList: TrackedTarget[] = [];
  const aliases: WaitAlias[] = [];

  const registerTarget = (target: TrackedTarget): void => {
    if (trackedByKey.has(target.key)) return;
    trackedByKey.set(target.key, target);
    trackedList.push(target);
  };

  // 1. 登记显式 targets，并收集入口需立即锁段的隐式 Case
  const implicitCaseIds = new Set<string>();
  for (const t of input.targets) {
    if (t.kind === 'run') {
      registerTarget({
        key: `run:${t.runId}`,
        ref: t.runId,
        kind: 'run',
        runId: t.runId,
        needsSegmentLock: false,
      });
    } else {
      const seg = t.segment;
      const waitId = seg !== undefined ? `${t.caseId}.s${seg}` : undefined;
      if (seg === undefined) implicitCaseIds.add(t.caseId);
      registerTarget({
        key: seg !== undefined ? `case:${t.caseId}.s${seg}` : `case:${t.caseId}:implicit`,
        ref: waitId ?? t.caseId,
        kind: 'case',
        caseId: t.caseId,
        targetSegment: seg,
        targetWaitId: waitId,
        needsSegmentLock: seg === undefined,
      });
    }
  }

  // 2. 入口并发同时发起：隐式 Case 锁段 + requestIds 解析（全受 hardDeadline 约束）
  const uniqueRequestIds = [...new Set(input.requestIds)];
  const initialCaseCache = new Map<
    string,
    { readonly ok: true; readonly data: CaseStatusSnapshotPort | null } | { readonly ok: false; readonly code: PublicErrorCode }
  >();
  const requestResults = new Map<
    string,
    { readonly ok: true; readonly data: RequestSnapshotPort | null } | { readonly ok: false; readonly code: PublicErrorCode }
  >();

  await Promise.all([
    ...[...implicitCaseIds].map(async (caseId) => {
      try {
        const data = await runWithDeadline(
          () => options.backend.queryCaseStatus(caseId),
          finalVerifyDeadline,
          nowMs,
        );
        initialCaseCache.set(caseId, { ok: true, data });
      } catch (err) {
        initialCaseCache.set(caseId, { ok: false, code: toPublicErrorCode(err) });
      }
    }),
    ...uniqueRequestIds.map(async (requestId) => {
      try {
        const data = await runWithDeadline(
          () => options.backend.queryRequest(requestId),
          finalVerifyDeadline,
          nowMs,
        );
        requestResults.set(requestId, { ok: true, data });
      } catch (err) {
        requestResults.set(requestId, { ok: false, code: toPublicErrorCode(err) });
      }
    }),
  ]);

  // 3. 绑定隐式锁段结果（失败永久锁存 error，绝不终核重绑），并同步对同一 Case 已观测到的显式未来段永久锁存 error
  for (const t of trackedList) {
    if (t.kind !== 'case' || !t.caseId) continue;
    const fetched = initialCaseCache.get(t.caseId);
    if (t.needsSegmentLock) {
      t.needsSegmentLock = false;
      if (!fetched || !fetched.ok) {
        t.lockedError = {
          code: fetched && !fetched.ok ? fetched.code : ERROR_CODES.INTERNAL_ERROR,
          reason: 'segment_lock_failed',
        };
        continue;
      }
      if (!fetched.data) {
        t.lockedError = { code: ERROR_CODES.NOT_FOUND, reason: 'case_not_found' };
        continue;
      }
      const seg = fetched.data.segment;
      if (!Number.isSafeInteger(seg) || seg < 1) {
        t.lockedError = { code: ERROR_CODES.INTERNAL_ERROR, reason: 'invalid_case_segment' };
        continue;
      }
      t.targetSegment = seg;
      t.targetWaitId = `${t.caseId}.s${seg}`;
    } else if (
      !t.lockedError &&
      t.targetSegment !== undefined &&
      fetched &&
      fetched.ok &&
      fetched.data &&
      fetched.data.segment < t.targetSegment
    ) {
      // 入口锁段已明确观察到 curSeg < targetSeg：立即永久锁存未来段错误
      t.lockedError = { code: ERROR_CODES.INVALID_INPUT, reason: 'future_segment' };
    }
  }

  // 4. 合并 requestIds 解析结果（同含 runId / caseId 优先 Run）
  for (const requestId of uniqueRequestIds) {
    const res = requestResults.get(requestId);
    if (!res || !res.ok) {
      registerTarget({
        key: `err:req:${requestId}`,
        ref: requestId,
        kind: 'run',
        needsSegmentLock: false,
        lockedError: {
          code: res && !res.ok ? res.code : ERROR_CODES.INTERNAL_ERROR,
          reason: 'request_lookup_failed',
        },
      });
      continue;
    }
    const reqView = res.data;
    if (!reqView) {
      registerTarget({
        key: `err:req:${requestId}`,
        ref: requestId,
        kind: 'run',
        needsSegmentLock: false,
        lockedError: { code: ERROR_CODES.NOT_FOUND, reason: 'request_not_found' },
      });
      continue;
    }

    const receiptRunId =
      typeof reqView.receipt['runId'] === 'string' && reqView.receipt['runId'].length > 0
        ? reqView.receipt['runId']
        : typeof reqView.payload['runId'] === 'string' && reqView.payload['runId'].length > 0
          ? reqView.payload['runId']
          : undefined;

    if (receiptRunId) {
      registerTarget({
        key: `run:${receiptRunId}`,
        ref: receiptRunId,
        kind: 'run',
        runId: receiptRunId,
        needsSegmentLock: false,
      });
      aliases.push({ requestId, ref: receiptRunId, kind: 'run' });
      continue;
    }

    if (reqView.caseId) {
      const seg =
        typeof reqView.receipt['segment'] === 'number' &&
        Number.isSafeInteger(reqView.receipt['segment']) &&
        reqView.receipt['segment'] >= 1
          ? reqView.receipt['segment']
          : reqView.segment;
      const waitId = `${reqView.caseId}.s${seg}`;
      registerTarget({
        key: `case:${reqView.caseId}.s${seg}`,
        ref: waitId,
        kind: 'case',
        caseId: reqView.caseId,
        targetSegment: seg,
        targetWaitId: waitId,
        needsSegmentLock: false,
      });
      aliases.push({ requestId, ref: waitId, kind: 'case' });
      continue;
    }

    registerTarget({
      key: `err:req:${requestId}`,
      ref: requestId,
      kind: 'run',
      needsSegmentLock: false,
      lockedError: { code: ERROR_CODES.NOT_FOUND, reason: 'request_target_unresolvable' },
    });
  }

  // 5. 隐式锁段与 requestIds 合并完成后按规范键二次去重，再校验 1..32 去重上限
  const dedupedTracked: TrackedTarget[] = [];
  const finalKeys = new Set<string>();
  for (const t of trackedList) {
    const canonicalKey =
      t.kind === 'case' && t.caseId && t.targetSegment !== undefined && !t.lockedError
        ? `case:${t.caseId}.s${t.targetSegment}`
        : t.key;
    if (finalKeys.has(canonicalKey)) continue;
    finalKeys.add(canonicalKey);
    dedupedTracked.push(t);
  }
  trackedList.length = 0;
  trackedList.push(...dedupedTracked);

  if (trackedList.length < 1 || trackedList.length > MAX_DEDUPED_TARGETS) {
    throw new InvalidParamsError(
      `overseer_wait 去重后目标数须在 1..${MAX_DEDUPED_TARGETS} 之间（当前 ${trackedList.length}）。`,
    );
  }

  // 6. 先订阅 .done 信号目录监听，再立即权威查询（单轮全部查询受传入截止线约束）
  const watcher = createSignalDirectoryWatcher(options.signalsDir);

  const pollOnce = async (
    queryDeadlineMs: number,
    isFinalVerify: boolean,
  ): Promise<WaitItem[]> => {
    const roundRunCache = new Map<
      string,
      { readonly ok: true; readonly data: RunStatusSnapshotPort | null } | { readonly ok: false; readonly code: PublicErrorCode; readonly timedOut: boolean }
    >();
    const roundCaseCache = new Map<
      string,
      { readonly ok: true; readonly data: CaseStatusSnapshotPort | null } | { readonly ok: false; readonly code: PublicErrorCode; readonly timedOut: boolean }
    >();

    const runIds = new Set<string>();
    const caseIds = new Set<string>();
    for (const t of trackedList) {
      if (t.lockedError) continue;
      if (t.kind === 'run' && t.runId) runIds.add(t.runId);
      if (t.kind === 'case' && t.caseId) caseIds.add(t.caseId);
    }

    await Promise.all([
      ...[...runIds].map(async (runId) => {
        try {
          const data = await runWithDeadline(
            () => options.backend.queryRunStatus(runId),
            queryDeadlineMs,
            nowMs,
          );
          roundRunCache.set(runId, { ok: true, data });
        } catch (err) {
          roundRunCache.set(runId, {
            ok: false,
            code: toPublicErrorCode(err),
            timedOut: err instanceof DeadlineExceededError,
          });
        }
      }),
      ...[...caseIds].map(async (caseId) => {
        try {
          const data = await runWithDeadline(
            () => options.backend.queryCaseStatus(caseId),
            queryDeadlineMs,
            nowMs,
          );
          roundCaseCache.set(caseId, { ok: true, data });
        } catch (err) {
          roundCaseCache.set(caseId, {
            ok: false,
            code: toPublicErrorCode(err),
            timedOut: err instanceof DeadlineExceededError,
          });
        }
      }),
    ]);

    return trackedList.map((t): WaitItem => {
      if (t.lockedError) return makeLockedErrorItem(t);

      if (t.kind === 'run' && t.runId) {
        const res = roundRunCache.get(t.runId);
        if (!res || !res.ok) {
          return {
            ref: t.ref,
            kind: 'run',
            state: 'error',
            runId: t.runId,
            errorCode: res && !res.ok ? res.code : ERROR_CODES.INTERNAL_ERROR,
            reason:
              res && !res.ok && res.timedOut
                ? (isFinalVerify ? 'final_verify_timeout' : 'query_timeout')
                : 'query_failed',
          };
        }
        if (!res.data) {
          return {
            ref: t.ref,
            kind: 'run',
            state: 'error',
            runId: t.runId,
            errorCode: ERROR_CODES.NOT_FOUND,
            reason: 'run_not_found',
          };
        }
        const run = res.data;
        const unresolved = run.isUnresolvedUnknown ? [run.runId] : undefined;
        const isBlindHidden = run.hidden === true || run.blindPending === true;
        if (isActiveRunStatus(run.status)) {
          return {
            ref: t.ref,
            kind: 'run',
            state: 'pending',
            runId: run.runId,
            caseId: run.caseId,
            segment: run.segment,
            status: run.status,
            ...(run.reason ? { reason: run.reason } : {}),
            ...(!isBlindHidden && run.activityText ? { summary: run.activityText } : {}),
          };
        }
        if (isTerminalRunStatus(run.status)) {
          const unknownSummary = formatUnresolvedUnknownSummary(run, isBlindHidden);
          return {
            ref: t.ref,
            kind: 'run',
            state: 'settled',
            runId: run.runId,
            caseId: run.caseId,
            segment: run.segment,
            status: run.status,
            ...(run.reason ? { reason: run.reason } : {}),
            ...(unknownSummary ? { summary: unknownSummary } : {}),
            ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
          };
        }
        return {
          ref: t.ref,
          kind: 'run',
          state: 'error',
          runId: run.runId,
          errorCode: ERROR_CODES.INTERNAL_ERROR,
          reason: 'invalid_run_status',
        };
      }

      const caseId = t.caseId!;
      const targetSeg = t.targetSegment!;
      const targetWaitId = t.targetWaitId ?? `${caseId}.s${targetSeg}`;
      const res = roundCaseCache.get(caseId);
      if (!res || !res.ok) {
        return {
          ref: targetWaitId,
          kind: 'case',
          state: 'error',
          caseId,
          segment: targetSeg,
          waitId: targetWaitId,
          errorCode: res && !res.ok ? res.code : ERROR_CODES.INTERNAL_ERROR,
          reason:
            res && !res.ok && res.timedOut
              ? (isFinalVerify ? 'final_verify_timeout' : 'query_timeout')
              : 'query_failed',
        };
      }
      if (!res.data) {
        return {
          ref: targetWaitId,
          kind: 'case',
          state: 'error',
          caseId,
          segment: targetSeg,
          waitId: targetWaitId,
          errorCode: ERROR_CODES.NOT_FOUND,
          reason: 'case_not_found',
        };
      }

      const c = res.data;
      const curSeg = c.segment;
      const unresolved = dedupeStrings(c.unresolvedRunIds);

      if (curSeg < targetSeg) {
        t.lockedError = { code: ERROR_CODES.INVALID_INPUT, reason: 'future_segment' };
        return {
          ref: targetWaitId,
          kind: 'case',
          state: 'error',
          caseId,
          segment: targetSeg,
          currentSegment: curSeg,
          waitId: targetWaitId,
          errorCode: ERROR_CODES.INVALID_INPUT,
          reason: 'future_segment',
        };
      }

      if (curSeg > targetSeg) {
        return {
          ref: targetWaitId,
          kind: 'case',
          state: 'superseded',
          caseId,
          segment: targetSeg,
          currentSegment: curSeg,
          waitId: targetWaitId,
          status: c.state,
          reason: 'segment_superseded',
          ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
        };
      }

      if (c.state === 'running') {
        return {
          ref: targetWaitId,
          kind: 'case',
          state: 'pending',
          caseId,
          segment: targetSeg,
          currentSegment: curSeg,
          waitId: targetWaitId,
          status: c.state,
          ...(c.reason ? { reason: c.reason } : {}),
          ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
        };
      }

      const compactExit = buildCompactExit(c, targetWaitId);
      const waitState = c.state === 'closed' ? 'settled' : 'awaiting_human';
      return {
        ref: targetWaitId,
        kind: 'case',
        state: waitState,
        caseId,
        segment: targetSeg,
        currentSegment: curSeg,
        waitId: targetWaitId,
        status: c.state,
        ...(c.reason ? { reason: c.reason } : {}),
        ...(compactExit ? { exit: compactExit } : {}),
        ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
      };
    });
  };

  try {
    const loopDeadline = Math.min(waitDeadline, hardDeadline);
    if (options.signal?.aborted) {
      throw new WaitCancelledError();
    }

    let items = await pollOnce(loopDeadline, false);

    while (true) {
      while (!isWaitSatisfied(items, input.mode)) {
        if (options.signal?.aborted) {
          throw new WaitCancelledError();
        }
        const remaining = loopDeadline - nowMs();
        if (remaining <= 0) break;
        await watcher.waitForSignal(Math.min(remaining, pollFallbackMs), options.signal);
        if (options.signal?.aborted) {
          throw new WaitCancelledError();
        }
        if (nowMs() >= loopDeadline) break;
        items = await pollOnce(loopDeadline, false);
      }

      if (options.signal?.aborted) {
        throw new WaitCancelledError();
      }

      // 7. 强制绕过缓存执行权威终核：超时或预算耗尽必须显式落 error，严禁沿用旧缓存伪造终态；
      //    若终核恢复为 pending 且仍在等待预算内（nowMs() < loopDeadline），须继续等待直至满足条件或真正到期
      items = await pollOnce(finalVerifyDeadline, true);

      if (options.signal?.aborted) {
        throw new WaitCancelledError();
      }

      const satisfied = isWaitSatisfied(items, input.mode);
      if (satisfied || nowMs() >= loopDeadline) {
        return {
          tool: 'overseer_wait',
          mode: input.mode,
          timedOut: !satisfied,
          cancelled: false,
          items,
          aliases,
          counts: computeWaitCounts(items),
          nextWait: buildNextWait(trackedList, items),
        };
      }
    }
  } finally {
    watcher.close();
  }
}
