// packages/mcp/src/submit-wait.ts — overseer_submit_wait 单次提交+阻塞等待编排器（写后取消隔离、.done 唤醒与权威终核）

import crypto from 'node:crypto';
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
  type SubmitWaitReceipt,
  type WaitAlias,
  type WaitItem,
  type WaitOutput,
  type WaitTarget,
} from '@ovsr/protocol';
import {
  InvalidParamsError,
  assertOptionalPositiveInt,
  assertPlainObject,
  validateCaseInput,
  validateDispatchInput,
} from './validation.ts';
import {
  formatUnresolvedUnknownSummary,
  type WaitQueryBackend,
} from './wait-orchestrator.ts';
import {
  DEFAULT_POLL_FALLBACK_MS,
  DEFAULT_TIMEOUT_SEC,
  DeadlineExceededError,
  FINAL_VERIFY_GRACE_MS,
  HARD_DEADLINE_MS,
  buildCompactExit,
  computeWaitCounts,
  createSignalDirectoryWatcher,
  dedupeStrings,
  runWithDeadline,
} from './wait-validate.ts';

export interface ValidatedSubmitWaitInput {
  readonly op: 'dispatch' | 'case';
  readonly payload: Record<string, unknown>;
  readonly requestId: string;
  readonly timeoutSec: number;
  readonly needsWorkspaceRoot: boolean;
}

export interface SubmitWaitBackend extends WaitQueryBackend {
  submitWrite(
    op: 'dispatch' | 'case',
    input: Record<string, unknown>,
    sessionRoot?: string,
    beforeSendCheck?: () => void,
  ): Promise<Readonly<Record<string, unknown>>>;
  resolveUniqueRoot?: () => Promise<string>;
}

export interface SubmitWaitOrchestratorOptions {
  readonly backend: SubmitWaitBackend;
  readonly signalsDir?: string;
  readonly pollFallbackMs?: number;
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
}

/** 外部取消信号触发：写后不启动新终核、不伪造撤销成功、由 MCP 层抑制回包。 */
export class SubmitWaitCancelledError extends Error {
  readonly requestId: string;
  readonly writeIssued: boolean;

  constructor(requestId: string, writeIssued: boolean) {
    super(`overseer_submit_wait 已收到外部取消信号（writeIssued=${String(writeIssued)}）。`);
    this.name = 'SubmitWaitCancelledError';
    this.requestId = requestId;
    this.writeIssued = writeIssued;
  }
}

export function hasExplicitWorkspaceInPayload(input: Record<string, unknown>): boolean {
  const ws = input['workspace'];
  const hasReuseWorkspaceId =
    ws !== null &&
    typeof ws === 'object' &&
    !Array.isArray(ws) &&
    (ws as Record<string, unknown>)['mode'] === 'reuse' &&
    typeof (ws as Record<string, unknown>)['workspaceId'] === 'string' &&
    String((ws as Record<string, unknown>)['workspaceId']).trim().length > 0;
  return Boolean(
    hasReuseWorkspaceId ||
      (typeof input['projectPath'] === 'string' && input['projectPath'].trim().length > 0) ||
      (typeof input['cwd'] === 'string' && input['cwd'].trim().length > 0) ||
      (typeof input['workspacePath'] === 'string' && input['workspacePath'].trim().length > 0) ||
      (typeof input['targetPath'] === 'string' && input['targetPath'].trim().length > 0) ||
      (typeof input['projectId'] === 'string' && input['projectId'].trim().length > 0),
  );
}

/**
 * 封闭复用 dispatch 与 case(start|resume) 校验，并支持可选整数 timeoutSec(1..600，默认 300)：
 * - 按是否含 action 区分 case 与 dispatch；
 * - 严格拒绝 pause/close/release、外层包装对象或自定义 mode；
 * - 校验失败零 IPC（直接抛 InvalidParamsError -> -32602）。
 */
export function validateSubmitWaitInput(raw: unknown): ValidatedSubmitWaitInput {
  const obj = assertPlainObject(raw, 'overseer_submit_wait');

  // 严禁自定义 wait mode（例如 mode: 'all' / 'any'）或外层包装
  if (Object.prototype.hasOwnProperty.call(obj, 'mode') && obj['mode'] !== undefined) {
    throw new InvalidParamsError('overseer_submit_wait 不接受自定义 mode 参数（单目标固定 mode="any"）。');
  }

  const timeoutSec =
    assertOptionalPositiveInt(obj['timeoutSec'], 'timeoutSec', 1, 600) ?? DEFAULT_TIMEOUT_SEC;

  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'timeoutSec') continue;
    rest[k] = v;
  }

  const hasAction = Object.prototype.hasOwnProperty.call(rest, 'action') && rest['action'] !== undefined;
  if (hasAction) {
    const action = rest['action'];
    if (action !== 'start' && action !== 'resume') {
      throw new InvalidParamsError(
        `overseer_submit_wait 的 case 分支仅支持 action="start" 或 "resume"，拒绝 "${String(action)}"。`,
      );
    }
    const validated = validateCaseInput(rest);
    const requestId = String(validated['requestId']).trim();
    const needsWorkspaceRoot = action === 'start' && !hasExplicitWorkspaceInPayload(validated);
    return {
      op: 'case',
      payload: { ...validated, requestId },
      requestId,
      timeoutSec,
      needsWorkspaceRoot,
    };
  }

  const validated = validateDispatchInput(rest);
  const requestId =
    typeof validated['requestId'] === 'string' && validated['requestId'].trim().length > 0
      ? validated['requestId'].trim()
      : `req-${crypto.randomUUID()}`;
  const needsWorkspaceRoot = !hasExplicitWorkspaceInPayload(validated);
  return {
    op: 'dispatch',
    payload: { ...validated, requestId },
    requestId,
    timeoutSec,
    needsWorkspaceRoot,
  };
}

function toPublicErrorCode(err: unknown): PublicErrorCode {
  if (err instanceof DeadlineExceededError) return ERROR_CODES.SIDECAR_OFFLINE;
  if (err instanceof ContractError) return mapToPublicErrorCode(err.code);
  return ERROR_CODES.INTERNAL_ERROR;
}

function asNonEmptyStr(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function asPositiveInt(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 1 ? val : undefined;
}

function waitForAbortOrSignal(
  watcher: { waitForSignal(ms: number): Promise<void> },
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return watcher.waitForSignal(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    void watcher.waitForSignal(ms).then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

function evaluateRunTargetItem(
  runId: string,
  res:
    | { readonly ok: true; readonly data: RunStatusSnapshotPort | null }
    | { readonly ok: false; readonly code: PublicErrorCode; readonly timedOut: boolean },
  isFinalVerify: boolean,
): WaitItem {
  if (!res.ok) {
    return {
      ref: runId,
      kind: 'run',
      state: 'error',
      runId,
      errorCode: res.code,
      reason: res.timedOut ? (isFinalVerify ? 'final_verify_timeout' : 'query_timeout') : 'query_failed',
    };
  }
  if (!res.data) {
    return {
      ref: runId,
      kind: 'run',
      state: 'error',
      runId,
      errorCode: ERROR_CODES.NOT_FOUND,
      reason: 'run_not_found',
    };
  }
  const run = res.data;
  const unresolved = run.isUnresolvedUnknown ? [run.runId] : undefined;
  const isBlindHidden = run.hidden === true || run.blindPending === true;
  if (isActiveRunStatus(run.status)) {
    return {
      ref: runId,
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
      ref: runId,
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
    ref: runId,
    kind: 'run',
    state: 'error',
    runId: run.runId,
    errorCode: ERROR_CODES.INTERNAL_ERROR,
    reason: 'invalid_run_status',
  };
}

function evaluateCaseTargetItem(
  caseId: string,
  requestSegment: number,
  res:
    | { readonly ok: true; readonly data: CaseStatusSnapshotPort | null }
    | { readonly ok: false; readonly code: PublicErrorCode; readonly timedOut: boolean },
  isFinalVerify: boolean,
): WaitItem {
  const requestWaitId = `${caseId}.s${requestSegment}`;
  if (!res.ok) {
    return {
      ref: requestWaitId,
      kind: 'case',
      state: 'error',
      caseId,
      segment: requestSegment,
      waitId: requestWaitId,
      errorCode: res.code,
      reason: res.timedOut ? (isFinalVerify ? 'final_verify_timeout' : 'query_timeout') : 'query_failed',
    };
  }
  if (!res.data) {
    return {
      ref: requestWaitId,
      kind: 'case',
      state: 'error',
      caseId,
      segment: requestSegment,
      waitId: requestWaitId,
      errorCode: ERROR_CODES.NOT_FOUND,
      reason: 'case_not_found',
    };
  }

  const c = res.data;
  const curSeg = c.segment;
  const unresolved = dedupeStrings(c.unresolvedRunIds);

  if (curSeg < requestSegment) {
    return {
      ref: requestWaitId,
      kind: 'case',
      state: 'error',
      caseId,
      segment: requestSegment,
      currentSegment: curSeg,
      waitId: requestWaitId,
      errorCode: ERROR_CODES.INVALID_INPUT,
      reason: 'future_segment',
    };
  }

  // 旧段 superseded 严禁串入新段 exit！
  if (curSeg > requestSegment) {
    return {
      ref: requestWaitId,
      kind: 'case',
      state: 'superseded',
      caseId,
      segment: requestSegment,
      currentSegment: curSeg,
      waitId: requestWaitId,
      status: c.state,
      reason: 'segment_superseded',
      ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
    };
  }

  if (c.state === 'running') {
    return {
      ref: requestWaitId,
      kind: 'case',
      state: 'pending',
      caseId,
      segment: requestSegment,
      currentSegment: curSeg,
      waitId: requestWaitId,
      status: c.state,
      ...(c.reason ? { reason: c.reason } : {}),
      ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
    };
  }

  const compactExit = buildCompactExit(c, requestWaitId);
  const waitState = c.state === 'closed' ? 'settled' : 'awaiting_human';
  return {
    ref: requestWaitId,
    kind: 'case',
    state: waitState,
    caseId,
    segment: requestSegment,
    currentSegment: curSeg,
    waitId: requestWaitId,
    status: c.state,
    ...(c.reason ? { reason: c.reason } : {}),
    ...(compactExit ? { exit: compactExit } : {}),
    ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
  };
}

/**
 * 执行 overseer_submit_wait 全链路：
 * 1. 入口单调计时（waitDeadline / hardDeadline=640s / finalVerifyDeadline=min(wait+30s, hard)）；
 * 2. 写前校验取消与预算，必要时探测唯一 roots/list，单次提交无缓存无自动重试；
 * 3. 写已发后隔离外部取消并有界等待写返回；取消后抑制回包，不启动新终核，不伪造撤销；
 * 4. .done 唤醒 + 15s 慢轮询兜底 + 终核绕过缓存回查 query(request) 与 status/case_status，重生成权威回执。
 */
export async function runSubmitWaitOrchestrator(
  rawInput: unknown,
  options: SubmitWaitOrchestratorOptions,
): Promise<{ readonly output: WaitOutput; readonly submittedRequestId: string }> {
  const input = validateSubmitWaitInput(rawInput);
  const nowMs = options.nowMs ?? (() => performance.now());
  const pollFallbackMs = options.pollFallbackMs ?? DEFAULT_POLL_FALLBACK_MS;
  const signal = options.signal;

  const startMs = nowMs();
  const waitDeadline = startMs + input.timeoutSec * 1000;
  const hardDeadline = startMs + HARD_DEADLINE_MS;
  const loopDeadline = Math.min(waitDeadline, hardDeadline);
  const finalVerifyDeadline = Math.min(waitDeadline + FINAL_VERIFY_GRACE_MS, hardDeadline);

  // 1. 写前检查取消与预算
  if (signal?.aborted) {
    throw new SubmitWaitCancelledError(input.requestId, false);
  }
  if (nowMs() >= loopDeadline) {
    throw new ContractError(ERROR_CODES.INTERNAL_ERROR, 'submit_wait 等待预算在提交前已耗尽。', {
      reason: 'budget_exhausted_before_submit',
    });
  }

  let sessionRoot: string | undefined;
  if (input.needsWorkspaceRoot && options.backend.resolveUniqueRoot) {
    try {
      sessionRoot = await runWithDeadline(
        () => options.backend.resolveUniqueRoot!(),
        loopDeadline,
        nowMs,
      );
    } catch (err) {
      if (signal?.aborted) {
        throw new SubmitWaitCancelledError(input.requestId, false);
      }
      throw err;
    }
  }

  // 写前复检取消与预算
  if (signal?.aborted) {
    throw new SubmitWaitCancelledError(input.requestId, false);
  }
  if (nowMs() >= loopDeadline) {
    throw new ContractError(ERROR_CODES.INTERNAL_ERROR, 'submit_wait 等待预算在提交前已耗尽。', {
      reason: 'budget_exhausted_before_submit',
    });
  }

  // 2. 单次提交写操作（写前 ensureSidecar 期间取消或预算耗尽均绝不发出写；写已发后隔离外部取消并有界等待返回，绝不自动重投）
  const beforeSendCheck = (): void => {
    if (signal?.aborted) {
      throw new SubmitWaitCancelledError(input.requestId, false);
    }
    if (nowMs() >= loopDeadline) {
      throw new ContractError(
        ERROR_CODES.INTERNAL_ERROR,
        'submit_wait 等待预算在 Sidecar 启动后、实际提交前已耗尽，未发出写请求。',
        { reason: 'budget_exhausted_before_submit' },
      );
    }
  };
  let submitData: Readonly<Record<string, unknown>>;
  try {
    submitData = await runWithDeadline(
      () => options.backend.submitWrite(input.op, input.payload, sessionRoot, beforeSendCheck),
      hardDeadline,
      nowMs,
    );
  } catch (err) {
    if (err instanceof SubmitWaitCancelledError) {
      throw err;
    }
    if (signal?.aborted) {
      // 写已发后若遇外部取消且在途写抛错，同样抑制回包，不伪造撤销或发送错误包
      throw new SubmitWaitCancelledError(input.requestId, true);
    }
    if (err instanceof DeadlineExceededError) {
      throw new ContractError(
        ERROR_CODES.WRITE_UNCERTAIN,
        `overseer_submit_wait 写请求（${input.requestId}）超过硬截止线且结果未明，请调用 query(request) 核实。`,
        {
          cause: err,
          reason: 'write_uncertain',
          details: {
            requestId: input.requestId,
            next: 'query_request',
          },
        },
      );
    }
    throw err;
  }

  // 写返回后若已取消：抑制回包，不启动新终核，不伪造撤销成功
  if (signal?.aborted) {
    throw new SubmitWaitCancelledError(input.requestId, true);
  }

  const submittedCaseId = asNonEmptyStr(submitData['caseId']);
  const submittedRunId = asNonEmptyStr(submitData['runId']);
  const submittedSegment = asPositiveInt(submitData['segment']) ?? 1;
  const submittedRevision = asPositiveInt(submitData['revision']);
  const submittedReplayed = typeof submitData['replayed'] === 'boolean' ? submitData['replayed'] : undefined;
  const submittedRunIds = Array.isArray(submitData['runIds'])
    ? (submitData['runIds'].filter((x): x is string => typeof x === 'string') as string[])
    : undefined;

  const trackKind: 'run' | 'case' =
    input.op === 'dispatch' && submittedRunId ? 'run' : 'case';

  const watcher = createSignalDirectoryWatcher(options.signalsDir);

  const pollTarget = async (
    deadlineMs: number,
    isFinalVerify: boolean,
  ): Promise<{
    readonly item: WaitItem;
    readonly runSnap?: RunStatusSnapshotPort | null;
    readonly caseSnap?: CaseStatusSnapshotPort | null;
  }> => {
    if (trackKind === 'run' && submittedRunId) {
      let runRes:
        | { readonly ok: true; readonly data: RunStatusSnapshotPort | null }
        | { readonly ok: false; readonly code: PublicErrorCode; readonly timedOut: boolean };
      try {
        const data = await runWithDeadline(
          () => options.backend.queryRunStatus(submittedRunId),
          deadlineMs,
          nowMs,
        );
        runRes = { ok: true, data };
      } catch (err) {
        runRes = {
          ok: false,
          code: toPublicErrorCode(err),
          timedOut: err instanceof DeadlineExceededError,
        };
      }
      return {
        item: evaluateRunTargetItem(submittedRunId, runRes, isFinalVerify),
        runSnap: runRes.ok ? runRes.data : undefined,
      };
    }

    if (!submittedCaseId) {
      return {
        item: {
          ref: input.requestId,
          kind: 'request',
          state: 'error',
          errorCode: ERROR_CODES.INTERNAL_ERROR,
          reason: 'missing_case_id_in_receipt',
        },
      };
    }

    let caseRes:
      | { readonly ok: true; readonly data: CaseStatusSnapshotPort | null }
      | { readonly ok: false; readonly code: PublicErrorCode; readonly timedOut: boolean };
    try {
      const data = await runWithDeadline(
        () => options.backend.queryCaseStatus(submittedCaseId),
        deadlineMs,
        nowMs,
      );
      caseRes = { ok: true, data };
    } catch (err) {
      caseRes = {
        ok: false,
        code: toPublicErrorCode(err),
        timedOut: err instanceof DeadlineExceededError,
      };
    }
    return {
      item: evaluateCaseTargetItem(submittedCaseId, submittedSegment, caseRes, isFinalVerify),
      caseSnap: caseRes.ok ? caseRes.data : undefined,
    };
  };

  try {
    // 3. 等待循环：.done 唤醒 + 15s 慢轮询兜底
    let latest = await pollTarget(loopDeadline, false);

    while (true) {
      while (latest.item.state === 'pending') {
        if (signal?.aborted) {
          throw new SubmitWaitCancelledError(input.requestId, true);
        }
        const remaining = loopDeadline - nowMs();
        if (remaining <= 0) break;
        await waitForAbortOrSignal(watcher, Math.min(remaining, pollFallbackMs), signal);
        if (signal?.aborted) {
          throw new SubmitWaitCancelledError(input.requestId, true);
        }
        if (nowMs() >= loopDeadline) break;
        latest = await pollTarget(loopDeadline, false);
      }

      if (signal?.aborted) {
        throw new SubmitWaitCancelledError(input.requestId, true);
      }

      // 4. 强制绕过缓存执行权威终核：并行回查 query(request) 与 status/case_status，重生成权威回执
      const [reqSnap, verifiedTarget, extraCaseSnap] = await Promise.all([
        runWithDeadline(
          () => options.backend.queryRequest(input.requestId),
          finalVerifyDeadline,
          nowMs,
        ).catch(() => null as RequestSnapshotPort | null),
        pollTarget(finalVerifyDeadline, true),
        trackKind === 'run' && submittedCaseId
          ? runWithDeadline(
              () => options.backend.queryCaseStatus(submittedCaseId),
              finalVerifyDeadline,
              nowMs,
            ).catch(() => null as CaseStatusSnapshotPort | null)
          : Promise.resolve(null as CaseStatusSnapshotPort | null),
      ]);

      if (signal?.aborted) {
        throw new SubmitWaitCancelledError(input.requestId, true);
      }

      latest = verifiedTarget;
      const satisfied = latest.item.state !== 'pending';
      if (!satisfied && nowMs() < loopDeadline) {
        continue;
      }

      const authCaseId = reqSnap?.caseId ?? submittedCaseId;
      const authRunId =
        asNonEmptyStr(reqSnap?.receipt['runId']) ?? submittedRunId ?? latest.runSnap?.runId;
      const authRequestSegment =
        asPositiveInt(reqSnap?.receipt['segment']) ??
        asPositiveInt(reqSnap?.segment) ??
        submittedSegment;
      const authRequestWaitId = authCaseId ? `${authCaseId}.s${authRequestSegment}` : undefined;

      const liveCaseSnap = verifiedTarget.caseSnap ?? extraCaseSnap ?? null;
      const currentSegment = liveCaseSnap?.segment;
      const currentWaitId =
        authCaseId && currentSegment !== undefined ? `${authCaseId}.s${currentSegment}` : undefined;

      // 仅当终核拿到实时 Case 快照时才填充当前 segment/waitId/state/revision，终核失败绝不拿历史请求段冒充当前段！
      const receipt: SubmitWaitReceipt = {
        requestId: input.requestId,
        ...(authRunId ? { runId: authRunId } : {}),
        ...(authCaseId ? { caseId: authCaseId } : {}),
        ...(authCaseId ? { requestSegment: authRequestSegment, requestWaitId: authRequestWaitId } : {}),
        ...(currentSegment !== undefined && currentWaitId !== undefined
          ? { segment: currentSegment, waitId: currentWaitId }
          : {}),
        ...(liveCaseSnap?.state ? { state: liveCaseSnap.state } : {}),
        ...(verifiedTarget.runSnap?.status ? { status: verifiedTarget.runSnap.status } : {}),
        ...(liveCaseSnap?.revision !== undefined ? { revision: liveCaseSnap.revision } : {}),
        ...(submittedReplayed !== undefined ? { replayed: submittedReplayed } : {}),
        ...(reqSnap?.action ? { action: reqSnap.action } : {}),
        ...(submittedRunIds && submittedRunIds.length > 0 ? { runIds: submittedRunIds } : {}),
      };

      const items: readonly WaitItem[] = [latest.item];
      const aliases: readonly WaitAlias[] =
        trackKind === 'run' && authRunId
          ? [{ requestId: input.requestId, ref: authRunId, kind: 'run' }]
          : authCaseId && authRequestWaitId
            ? [{ requestId: input.requestId, ref: authRequestWaitId, kind: 'case' }]
            : [];

      let nextWait: WaitOutput['nextWait'] = null;
      if (latest.item.state === 'pending') {
        const pendingTarget: WaitTarget | null =
          trackKind === 'run' && authRunId
            ? { kind: 'run', runId: authRunId }
            : authCaseId && authRequestWaitId
              ? {
                  kind: 'case',
                  caseId: authCaseId,
                  segment: authRequestSegment,
                  waitId: authRequestWaitId,
                }
              : null;
        if (pendingTarget) {
          nextWait = {
            mode: 'any',
            timeoutSec: input.timeoutSec,
            targets: [pendingTarget],
          };
        }
      }

      const output: WaitOutput = {
        tool: 'overseer_submit_wait',
        mode: 'any',
        timedOut: !satisfied,
        cancelled: false,
        items,
        aliases,
        counts: computeWaitCounts(items),
        nextWait,
        receipt,
      };
      return { output, submittedRequestId: input.requestId };
    }
  } finally {
    watcher.close();
  }
}
