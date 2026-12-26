// packages/drivers/src/acp-stop-budget.ts — ACP 阶段 1 统一切片预算、唯一单调停止截止与 stdout EOF 收敛守卫

import type { AcpTransport } from './acp-transport.ts';
import type { PromptWriteState } from './acp-lifecycle-helpers.ts';

export const DEFAULT_PHASE1_MS = 4_000;
export const MAX_PHASE1_CLOSE_RESERVE_MS = 700;
export const DEFAULT_PHASE1_EXIT_MARGIN_MS = 1_800;
export const DEFAULT_PERMISSION_CANCEL_REPLY_SLICE_MS = 500;
export const DEFAULT_STDOUT_EOF_CONVERGE_MS = 500;

export interface Phase1SliceBudgets {
  readonly phase1Ms: number;
  readonly cancelBudgetMs: number;
  readonly closeReserveMs: number;
  readonly exitMarginMs: number;
}

/**
 * 纯函数：按阶段 1 实际剩余预算比例预留 closeReserve（默认 <= 700ms）与 exitMargin（默认 >= 1800ms），
 * 其余归入 session/cancel 写入与等终帧共享的 cancelBudgetMs。
 */
export function computePhase1SliceBudgets(phase1Ms: number): Phase1SliceBudgets {
  const total = Math.max(0, Math.floor(phase1Ms));
  if (total === 0) {
    return {
      phase1Ms: 0,
      cancelBudgetMs: 0,
      closeReserveMs: 0,
      exitMarginMs: 0,
    };
  }
  const closeReserveMs = Math.min(
    MAX_PHASE1_CLOSE_RESERVE_MS,
    Math.floor((total * MAX_PHASE1_CLOSE_RESERVE_MS) / DEFAULT_PHASE1_MS),
  );
  const exitMarginMs = Math.min(
    Math.max(0, total - closeReserveMs),
    Math.floor((total * DEFAULT_PHASE1_EXIT_MARGIN_MS) / DEFAULT_PHASE1_MS),
  );
  const cancelBudgetMs = Math.max(0, total - closeReserveMs - exitMarginMs);
  return {
    phase1Ms: total,
    cancelBudgetMs,
    closeReserveMs,
    exitMarginMs,
  };
}

export function raceWithBoundedTimeout(
  racers: readonly Promise<unknown>[],
  ms: number,
): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(timedOut);
    };
    const timer = setTimeout(() => finish(true), Math.max(1, Math.floor(ms)));
    for (const p of racers) {
      void p.then(
        () => finish(false),
        () => finish(false),
      );
    }
  });
}

/**
 * 在唯一单调停止总预算内以有界短切片（min(500, remaining)）提交权限取消回复，
 * 超时即返回交由共享截止停机继续推进，绝不阻塞或重启 8s 总预算。
 */
export async function sendBoundedPermissionCancelReply(params: {
  readonly transport: AcpTransport;
  readonly requestId: number | string;
  readonly remainingBudgetMs: number;
  readonly maxSliceMs?: number;
}): Promise<void> {
  const maxSlice = params.maxSliceMs ?? DEFAULT_PERMISSION_CANCEL_REPLY_SLICE_MS;
  const sliceMs = Math.min(maxSlice, Math.max(0, Math.floor(params.remainingBudgetMs)));
  if (sliceMs <= 0) return;

  const replyPromise = params.transport
    .sendResponse(params.requestId, { outcome: { outcome: 'cancelled' } })
    .catch(() => {});
  await raceWithBoundedTimeout([replyPromise], sliceMs);
}

export interface RunPhase1GracefulStopInput {
  readonly transport: AcpTransport;
  readonly sessionId: string | null;
  readonly promptWriteState: PromptWriteState;
  readonly isPromptTerminalReceived: () => boolean;
  readonly isChildAlive: () => boolean;
  readonly deliveryUnconfirmed: boolean;
  readonly phase1Ms: number;
  readonly phase1Deadline: number;
  readonly monotonicNow: () => number;
  readonly promptResponsePromise: Promise<unknown> | null;
  readonly childExitPromise: Promise<void> | null;
}

/**
 * 执行 ACP 阶段 1 优雅停止：
 * - session/cancel 写入与等终帧共同受限于 cancelDeadline = phase1Deadline - closeReserve - exitMargin；
 * - 任一步骤超时立置 timedOut 标志跳过后续协议操作直接推进 endStdin()，迟到回调绝不再发 RPC。
 */
export async function runPhase1GracefulStop(
  input: RunPhase1GracefulStopInput,
): Promise<boolean> {
  const {
    transport,
    sessionId,
    promptWriteState,
    isPromptTerminalReceived,
    isChildAlive,
    deliveryUnconfirmed,
    phase1Ms,
    phase1Deadline,
    monotonicNow,
    promptResponsePromise,
    childExitPromise,
  } = input;

  if (deliveryUnconfirmed) {
    transport.endStdin();
    return false;
  }

  const slices = computePhase1SliceBudgets(phase1Ms);
  const sendDeadline = phase1Deadline - slices.exitMarginMs;
  const cancelDeadline = sendDeadline - slices.closeReserveMs;

  let sent = false;
  let cancelTimedOut = false;

  if (
    sessionId &&
    (promptWriteState === 'confirmed' || promptWriteState === 'pending') &&
    !isPromptTerminalReceived() &&
    isChildAlive()
  ) {
    const writeRemaining = Math.max(0, cancelDeadline - monotonicNow());
    if (writeRemaining > 0) {
      let writeResolved = false;
      let writeErrored = false;
      const cancelWrite = transport.sendNotification('session/cancel', { sessionId }).then(
        () => {
          writeResolved = true;
        },
        () => {
          writeErrored = true;
        },
      );
      const writeRacers: Array<Promise<unknown>> = [cancelWrite];
      if (childExitPromise) writeRacers.push(childExitPromise);
      const timedOut = await raceWithBoundedTimeout(writeRacers, writeRemaining);
      if (timedOut && !writeResolved && !writeErrored) {
        cancelTimedOut = true;
      } else if (writeResolved && !writeErrored) {
        sent = true;
      }
    } else {
      cancelTimedOut = true;
    }

    if (
      sent &&
      !cancelTimedOut &&
      promptResponsePromise &&
      !isPromptTerminalReceived() &&
      isChildAlive()
    ) {
      const waitCancelMs = Math.max(0, cancelDeadline - monotonicNow());
      if (waitCancelMs > 0) {
        const racers: Array<Promise<unknown>> = [promptResponsePromise];
        if (childExitPromise) racers.push(childExitPromise);
        await raceWithBoundedTimeout(racers, waitCancelMs);
      }
    }
  }

  if (!cancelTimedOut && sessionId && isChildAlive()) {
    const closeBudget = Math.min(
      slices.closeReserveMs,
      Math.max(0, sendDeadline - monotonicNow()),
    );
    if (closeBudget > 0) {
      const closeReq = transport
        .request('session/close', { sessionId }, { timeoutMs: closeBudget })
        .catch(() => {});
      const closeRacers: Array<Promise<unknown>> = [closeReq];
      if (childExitPromise) closeRacers.push(childExitPromise);
      await raceWithBoundedTimeout(closeRacers, closeBudget);
    }
  }

  transport.endStdin();
  return sent;
}

/** 若已锁存 endTurnReceived 且进程仍存活，于剩余优雅预算内发 session/close + endStdin 促其优雅退出。 */
export async function closeAcpSessionAfterEndTurn(params: {
  readonly transport: AcpTransport;
  readonly sessionId: string | null;
  readonly remainingBudgetMs: number;
}): Promise<void> {
  if (params.sessionId) {
    const closeBudget = Math.min(
      MAX_PHASE1_CLOSE_RESERVE_MS,
      Math.floor((Math.max(0, params.remainingBudgetMs) * DEFAULT_PHASE1_MS) / 8_000),
    );
    if (closeBudget > 0) {
      await params.transport
        .request('session/close', { sessionId: params.sessionId }, { timeoutMs: closeBudget })
        .catch(() => {});
    }
  }
  params.transport.endStdin();
}

export interface StdoutEofConvergenceGuardOptions {
  readonly convergeMs?: number;
  readonly isPromptInFlight: () => boolean;
  readonly isTerminalReceived: () => boolean;
  readonly isChildAlive: () => boolean;
  readonly isStopStarted: () => boolean;
  readonly onConvergeTimeout: () => void;
}

export interface StdoutEofConvergenceGuard {
  readonly eofSeen: boolean;
  markEofSeen(): void;
  onPromptInFlight(): void;
  cancel(): void;
}

/**
 * pending / confirmed 共用 stdoutEofSeen 收敛守卫：
 * 无论 EOF 早于还是晚于 prompt 写确认到达，均调度单次排空收敛检查（默认 500ms）；
 * 到期时重查终帧（含无换行尾帧）、进程存活与停机状态，未终态且进程仍存活则触发 requestStop('stdout_eof')。
 */
export function createStdoutEofConvergenceGuard(
  options: StdoutEofConvergenceGuardOptions,
): StdoutEofConvergenceGuard {
  const convergeMs = Math.max(1, Math.floor(options.convergeMs ?? DEFAULT_STDOUT_EOF_CONVERGE_MS));
  let eofSeen = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancel = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleIfNeeded = (): void => {
    if (!eofSeen || timer !== null) return;
    if (!options.isPromptInFlight()) return;
    if (options.isTerminalReceived() || !options.isChildAlive() || options.isStopStarted()) {
      return;
    }

    timer = setTimeout(() => {
      timer = null;
      if (options.isTerminalReceived() || !options.isChildAlive() || options.isStopStarted()) {
        return;
      }
      if (!options.isPromptInFlight()) {
        return;
      }
      options.onConvergeTimeout();
    }, convergeMs);
  };

  return {
    get eofSeen(): boolean {
      return eofSeen;
    },
    markEofSeen(): void {
      eofSeen = true;
      scheduleIfNeeded();
    },
    onPromptInFlight(): void {
      if (eofSeen) {
        scheduleIfNeeded();
      }
    },
    cancel,
  };
}
