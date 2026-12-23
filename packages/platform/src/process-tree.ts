// packages/platform/src/process-tree.ts — 8s 四阶段进程树停稳控制器与精确 6 键 stopEvidence

import { execFile } from 'node:child_process';
import type {
  ProcessTreePort,
  ProcessTreeStopOptions,
  ProcessTreeStopResult,
  StopEvidence,
  StopResidualRisk,
} from '@ovsr/protocol';

const DEFAULT_TOTAL_BUDGET_MS = 8_000;
const DEFAULT_POSIX_TERM_GRACE_MS = 500;

export interface DestroyableStreamLike {
  destroy(): void;
}

export interface ProcessLike {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdin?: DestroyableStreamLike | null;
  readonly stdout?: DestroyableStreamLike | null;
  readonly stderr?: DestroyableStreamLike | null;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export interface TaskkillResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly spawnError?: string;
}

export type TaskkillExecutor = (pid: number, timeoutMs: number) => Promise<TaskkillResult>;

export type PosixGroupKiller = (negPid: number, signal: NodeJS.Signals) => {
  readonly ok: boolean;
  readonly code?: string;
};

export interface ProcessTreeBudget {
  readonly totalMs: number;
  readonly gracefulMs: number;
  readonly killMs: number;
  readonly drainMs: number;
}

export interface ProcessTreeControllerOptions {
  readonly child: ProcessLike;
  readonly budgetMs?: number;
  readonly skipGracefulWait?: boolean;
  readonly posixTermGraceMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly sendProtocolCancel?: () => Promise<boolean> | boolean;
  readonly execTaskkill?: TaskkillExecutor;
  readonly killGroup?: PosixGroupKiller;
}

/**
 * 计算 8s 四阶段停稳三段等待预算：
 * 默认 8000ms -> 4000ms 优雅取消 / 3000ms 强杀观察 / 1000ms 收尾；
 * 小预算按比例缩放，前两段向下取整、余数归收尾；skipGracefulWait=true 将优雅预算置零。
 */
export function computeProcessTreeBudget(
  totalBudgetMs: number = DEFAULT_TOTAL_BUDGET_MS,
  skipGracefulWait: boolean = false,
): ProcessTreeBudget {
  const totalMs = Math.max(0, Math.floor(totalBudgetMs));
  const baseGraceful = Math.floor((totalMs * 4_000) / 8_000);
  const killMs = Math.floor((totalMs * 3_000) / 8_000);
  const drainMs = Math.max(0, totalMs - baseGraceful - killMs);
  return {
    totalMs,
    gracefulMs: skipGracefulWait ? 0 : baseGraceful,
    killMs,
    drainMs,
  };
}

/**
 * 强杀后风险优先级：
 * kill_timeout -> process_still_alive -> pipe_open_after_exit -> kill_failed -> descendants_unverified
 */
export function computeStopResidualRisk(input: {
  readonly forced: boolean;
  readonly killTimedOut: boolean;
  readonly killFailed: boolean;
  readonly exitSeen: boolean;
  readonly closeSeen: boolean;
}): StopResidualRisk | null {
  if (input.killTimedOut) return 'kill_timeout';
  if (!input.exitSeen) return 'process_still_alive';
  if (!input.closeSeen) return 'pipe_open_after_exit';
  if (input.killFailed) return 'kill_failed';
  if (input.forced) return 'descendants_unverified';
  return null;
}

/** 判断 stopEvidence 是否证明进程树完全停稳（已启动须 exitSeen && closeSeen && !residualRisk；未启动且两项为 null 亦视为干净）。 */
export function isStopEvidenceSettled(evidence: StopEvidence): boolean {
  if (evidence.residualRisk !== null) return false;
  if (evidence.exitSeen === null && evidence.closeSeen === null) {
    return !evidence.forced;
  }
  return evidence.exitSeen === true && evidence.closeSeen === true;
}

function defaultExecTaskkill(pid: number, timeoutMs: number): Promise<TaskkillResult> {
  return new Promise((resolve) => {
    execFile(
      'taskkill.exe',
      ['/PID', String(pid), '/T', '/F'],
      {
        windowsHide: true,
        timeout: Math.max(1, Math.floor(timeoutMs)),
      },
      (err) => {
        if (!err) {
          resolve({ exitCode: 0, timedOut: false });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string | null;
          code?: number | string;
        };
        if (execErr.killed === true) {
          resolve({ exitCode: null, timedOut: true });
          return;
        }
        if (typeof execErr.code === 'number') {
          resolve({ exitCode: execErr.code, timedOut: false });
          return;
        }
        resolve({
          exitCode: null,
          timedOut: false,
          spawnError: typeof execErr.code === 'string' ? execErr.code : execErr.message,
        });
      },
    );
  });
}

function defaultKillGroup(
  negPid: number,
  signal: NodeJS.Signals,
): { readonly ok: boolean; readonly code?: string } {
  try {
    process.kill(negPid, signal);
    return { ok: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return { ok: true, code: 'ESRCH' };
    }
    return { ok: false, code: code ?? 'KILL_ERROR' };
  }
}

export function createProcessTreeController(
  options: ProcessTreeControllerOptions,
): ProcessTreePort {
  const { child } = options;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => performance.now());
  const execTaskkill = options.execTaskkill ?? defaultExecTaskkill;
  const killGroup = options.killGroup ?? defaultKillGroup;
  const posixTermGraceMs = options.posixTermGraceMs ?? DEFAULT_POSIX_TERM_GRACE_MS;
  const defaultBudgetMs = options.budgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
  const defaultSkipGracefulWait = options.skipGracefulWait ?? false;

  let exitSeen = child.exitCode !== null || child.signalCode !== null;
  let closeSeen = false;
  let pipesForceDestroyed = false;
  let endTurnLatched = false;
  let stopPromise: Promise<ProcessTreeStopResult> | null = null;
  let latchedCause = '';

  const exitWaiters = new Set<() => void>();
  const closeWaiters = new Set<() => void>();

  const notifyAll = (set: Set<() => void>): void => {
    for (const fn of [...set]) {
      fn();
    }
    set.clear();
  };

  const syncExitState = (): boolean => {
    if (!exitSeen && (child.exitCode !== null || child.signalCode !== null)) {
      exitSeen = true;
      notifyAll(exitWaiters);
    }
    return exitSeen;
  };

  const onExit = (): void => {
    exitSeen = true;
    notifyAll(exitWaiters);
  };

  const onClose = (): void => {
    // 主动销毁管道触发的 close 绝不计入自然闭合
    if (!pipesForceDestroyed) {
      closeSeen = true;
    }
    notifyAll(closeWaiters);
  };

  if (!exitSeen) {
    child.once('exit', onExit);
  }
  child.once('close', onClose);

  const waitForCondition = (
    check: () => boolean,
    waiterSet: Set<() => void>,
    timeoutMs: number,
  ): Promise<boolean> => {
    if (check()) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiterSet.delete(onNotify);
        resolve(value);
      };
      const onNotify = () => {
        if (check()) finish(true);
      };
      const timer = setTimeout(() => finish(check()), Math.max(1, Math.floor(timeoutMs)));
      waiterSet.add(onNotify);
    });
  };

  const destroyPipes = (): void => {
    pipesForceDestroyed = true;
    try {
      child.stdin?.destroy();
    } catch {
      // 忽略管道销毁错误
    }
    try {
      child.stdout?.destroy();
    } catch {
      // 忽略管道销毁错误
    }
    try {
      child.stderr?.destroy();
    } catch {
      // 忽略管道销毁错误
    }
  };

  const runStopSequence = async (
    cause: string,
    stopOptions?: ProcessTreeStopOptions,
  ): Promise<ProcessTreeStopResult> => {
    const budget = computeProcessTreeBudget(
      stopOptions?.budgetMs ?? defaultBudgetMs,
      stopOptions?.skipGracefulWait ?? defaultSkipGracefulWait,
    );
    let protocolStop: boolean | null = null;
    let forced = false;
    let killExit: number | null = null;
    let killTimedOut = false;
    let killFailed = false;

    // 阶段 1：优雅取消（若已锁存 endTurnReceived，严禁再发 cancel，但仍允许进程在窗口内自然退出）
    if (!syncExitState() && budget.gracefulMs > 0) {
      const phase1Start = now();
      if (!endTurnLatched && options.sendProtocolCancel) {
        let rawCancel: Promise<boolean> | boolean;
        let syncThrew = false;
        try {
          rawCancel = options.sendProtocolCancel();
        } catch {
          rawCancel = false;
          syncThrew = true;
        }

        if (syncThrew) {
          protocolStop = false;
        } else if (typeof rawCancel === 'boolean') {
          protocolStop = rawCancel;
        } else {
          const cancelPromise = Promise.resolve(rawCancel);
          // 对滞后 rejection 提前挂载吞错，防止超时/已退出后触发 UnhandledPromiseRejection
          cancelPromise.catch(() => false);

          const remainingForCancel = Math.max(0, budget.gracefulMs - (now() - phase1Start));
          type CancelRaceOutcome =
            | { readonly kind: 'resolved'; readonly value: boolean }
            | { readonly kind: 'rejected' }
            | { readonly kind: 'aborted' };

          let timer: ReturnType<typeof setTimeout> | undefined;
          let onExitRace: (() => void) | undefined;

          const abortPromise = new Promise<CancelRaceOutcome>((resolve) => {
            let done = false;
            const abort = () => {
              if (done) return;
              done = true;
              resolve({ kind: 'aborted' });
            };
            if (remainingForCancel <= 0) {
              abort();
              return;
            }
            onExitRace = () => {
              if (syncExitState()) abort();
            };
            exitWaiters.add(onExitRace);
            queueMicrotask(() => {
              if (syncExitState()) abort();
            });
            timer = setTimeout(abort, Math.max(1, Math.floor(remainingForCancel)));
          });

          const cancelAttempt: Promise<CancelRaceOutcome> = cancelPromise.then(
            (val) => ({ kind: 'resolved', value: Boolean(val) }),
            () => ({ kind: 'rejected' }),
          );

          const raceResult = await Promise.race([cancelAttempt, abortPromise]);
          if (timer !== undefined) clearTimeout(timer);
          if (onExitRace !== undefined) exitWaiters.delete(onExitRace);

          protocolStop = raceResult.kind === 'resolved' ? raceResult.value : false;
        }
      }
      if (!syncExitState()) {
        const remainingPhase1 = Math.max(0, budget.gracefulMs - (now() - phase1Start));
        await waitForCondition(syncExitState, exitWaiters, remainingPhase1);
      }
    }

    // 阶段 2：强杀观察（发出强杀前同步核验 exitCode/signalCode，已退出绝不按 PID 追杀）
    const pid = child.pid;
    const hasValidPid = typeof pid === 'number' && Number.isInteger(pid) && pid > 0;
    if (!syncExitState() && hasValidPid) {
      const phase2Start = now();
      forced = true;

      if (platform === 'win32') {
        const result = await execTaskkill(pid, Math.max(1, budget.killMs));
        if (result.timedOut) {
          killTimedOut = true;
          killExit = null;
        } else if (result.spawnError) {
          killFailed = true;
          killExit = null;
        } else {
          killExit = result.exitCode;
          if (result.exitCode !== 0 && result.exitCode !== 128) {
            killFailed = true;
          }
        }
        const remainingPhase2 = Math.max(0, budget.killMs - (now() - phase2Start));
        await waitForCondition(syncExitState, exitWaiters, remainingPhase2);
      } else {
        const termRes = killGroup(-pid, 'SIGTERM');
        if (!termRes.ok) {
          killFailed = true;
        }
        const graceBudget = Math.min(
          posixTermGraceMs,
          Math.max(0, budget.killMs - (now() - phase2Start)),
        );
        const exitedAfterTerm = await waitForCondition(syncExitState, exitWaiters, graceBudget);
        if (!exitedAfterTerm && !syncExitState()) {
          const killRes = killGroup(-pid, 'SIGKILL');
          if (!killRes.ok) {
            killFailed = true;
            killExit = null;
          } else {
            killExit = 0;
          }
          const remainingPhase2 = Math.max(0, budget.killMs - (now() - phase2Start));
          await waitForCondition(syncExitState, exitWaiters, remainingPhase2);
        } else {
          killExit = 0;
        }
      }
    }

    // 阶段 3：收尾（观测自然 close，超时仍未闭合则主动销毁管道但不计入 closeSeen）
    if (syncExitState() && !closeSeen) {
      await waitForCondition(() => closeSeen, closeWaiters, budget.drainMs);
      if (!closeSeen) {
        destroyPipes();
      }
    }

    // 阶段 4：生成精确 6 键 stopEvidence
    syncExitState();
    const residualRisk = computeStopResidualRisk({
      forced,
      killTimedOut,
      killFailed,
      exitSeen,
      closeSeen,
    });

    const evidence: StopEvidence = {
      protocolStop,
      forced,
      killExit,
      exitSeen,
      closeSeen,
      residualRisk,
    };

    return {
      cause,
      endTurnReceived: endTurnLatched,
      evidence,
    };
  };

  return {
    get endTurnReceived(): boolean {
      return endTurnLatched;
    },
    markEndTurnReceived(): void {
      endTurnLatched = true;
    },
    stop(cause: string, stopOptions?: ProcessTreeStopOptions): Promise<ProcessTreeStopResult> {
      if (stopPromise) return stopPromise;
      latchedCause = cause;
      stopPromise = runStopSequence(latchedCause, stopOptions);
      return stopPromise;
    },
  };
}
