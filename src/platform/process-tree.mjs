// 纯 Node 进程树托管与四阶段单调预算停稳状态机（平台层，仅依赖 node:* 与 src/shared/）。
import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const DEFAULT_STOP_BUDGET_MS = 8_000;
export const DEFAULT_GRACEFUL_BUDGET_MS = 4_000;
export const DEFAULT_FORCE_KILL_BUDGET_MS = 3_000;
export const DEFAULT_CLEANUP_BUDGET_MS = 1_000;
export const POSIX_SIGTERM_GRACE_MS = 500;

function toPositiveMs(value, fallback) {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}

function toNonNegativeMs(value, fallback) {
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/**
 * 构造统一结构化 stopEvidence（精确 6 键，无证据填 null，绝不伪造活跃进程数为 0）。
 * @param {Partial<{
 *   protocolStop: boolean | null,
 *   forced: boolean | null,
 *   killExit: number | string | null,
 *   exitSeen: boolean | null,
 *   closeSeen: boolean | null,
 *   residualRisk: boolean | string | null,
 * }>} [fields]
 */
export function makeStopEvidence(fields = {}) {
  return {
    protocolStop: fields.protocolStop === undefined ? null : fields.protocolStop,
    forced: fields.forced === undefined ? null : fields.forced,
    killExit: fields.killExit === undefined ? null : fields.killExit,
    exitSeen: fields.exitSeen === undefined ? null : fields.exitSeen,
    closeSeen: fields.closeSeen === undefined ? null : fields.closeSeen,
    residualRisk: fields.residualRisk === undefined ? null : fields.residualRisk,
  };
}

/**
 * 创建 8s 四阶段单调预算（默认：优雅取消 4s + 强杀观察 3s + 收尾 1s）；
 * 若调用方传入更小的 totalBudgetMs，则按 4:3:1 比例缩放，绝不超出总预算。
 */
export function createStopBudget({
  totalBudgetMs = DEFAULT_STOP_BUDGET_MS,
  gracefulBudgetMs = DEFAULT_GRACEFUL_BUDGET_MS,
  forceKillBudgetMs = DEFAULT_FORCE_KILL_BUDGET_MS,
  cleanupBudgetMs = DEFAULT_CLEANUP_BUDGET_MS,
  nowFn = () => performance.now(),
} = {}) {
  const safeTotal = toPositiveMs(totalBudgetMs, DEFAULT_STOP_BUDGET_MS);
  const defaultSum = DEFAULT_GRACEFUL_BUDGET_MS + DEFAULT_FORCE_KILL_BUDGET_MS + DEFAULT_CLEANUP_BUDGET_MS;
  const reqGraceful = toNonNegativeMs(gracefulBudgetMs, DEFAULT_GRACEFUL_BUDGET_MS);
  const reqForce = toNonNegativeMs(forceKillBudgetMs, DEFAULT_FORCE_KILL_BUDGET_MS);
  const reqCleanup = toNonNegativeMs(cleanupBudgetMs, DEFAULT_CLEANUP_BUDGET_MS);
  const reqSum = reqGraceful + reqForce + reqCleanup;

  let gracefulLimit;
  let forceLimit;
  let cleanupLimit;
  if (reqSum <= safeTotal) {
    gracefulLimit = reqGraceful;
    forceLimit = reqForce;
    cleanupLimit = reqCleanup;
  } else {
    const scaleDenom = reqSum > 0 ? reqSum : defaultSum;
    gracefulLimit = Math.floor((safeTotal * (reqGraceful / scaleDenom)));
    forceLimit = Math.floor((safeTotal * (reqForce / scaleDenom)));
    cleanupLimit = Math.max(0, safeTotal - gracefulLimit - forceLimit);
  }

  const startMonoMs = nowFn();
  const deadlineMonoMs = startMonoMs + safeTotal;
  const remainingMs = () => Math.max(0, Math.floor(deadlineMonoMs - nowFn()));

  return {
    totalBudgetMs: safeTotal,
    gracefulBudgetMs: gracefulLimit,
    forceKillBudgetMs: forceLimit,
    cleanupBudgetMs: cleanupLimit,
    startMonoMs,
    deadlineMonoMs,
    remainingMs,
    gracefulRemainingMs() {
      const rem = remainingMs();
      const reserve = Math.min(rem, forceLimit + cleanupLimit);
      return Math.max(0, Math.min(gracefulLimit, rem - reserve));
    },
    forceKillRemainingMs() {
      const rem = remainingMs();
      const reserve = Math.min(rem, cleanupLimit);
      return Math.max(0, Math.min(forceLimit, rem - reserve));
    },
    cleanupRemainingMs() {
      return Math.max(0, Math.min(cleanupLimit, remainingMs()));
    },
  };
}

function waitEventWithTimeout(isReady, subscribe, timeoutMs) {
  if (isReady()) return Promise.resolve(true);
  const ms = Math.floor(timeoutMs);
  if (ms <= 0) return Promise.resolve(isReady());
  return new Promise((resolve) => {
    let settled = false;
    let off = () => {};
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { off(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(isReady()), ms);
    off = subscribe(() => finish(true));
    if (isReady()) finish(true);
  });
}

function runTaskkillAsync(pid, timeoutMs, execFileFn) {
  return new Promise((resolve) => {
    let settled = false;
    let proc = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      resolve(result);
    };
    // 防御注入测试桩忽略 timeout 或永不回调
    const guardTimer = setTimeout(() => {
      try { proc?.kill?.(); } catch {}
      finish({
        attempted: true,
        forced: true,
        killExit: 'ETIMEDOUT',
        timedOut: true,
        notFound: false,
        residualRisk: 'kill_timeout',
      });
    }, Math.max(1, Math.floor(timeoutMs)));

    try {
      proc = execFileFn(
        'taskkill.exe',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: Math.max(1, Math.floor(timeoutMs)) },
        (err) => {
          if (!err) {
            finish({
              attempted: true,
              forced: true,
              killExit: 0,
              timedOut: false,
              notFound: false,
              residualRisk: null,
            });
            return;
          }
          const numericCode =
            typeof err.status === 'number'
              ? err.status
              : typeof err.code === 'number'
                ? err.code
                : null;
          if (numericCode === 128) {
            // 128：目标进程在 taskkill 抵达前已退出（仅作辅助信息）
            finish({
              attempted: true,
              forced: true,
              killExit: 128,
              timedOut: false,
              notFound: true,
              residualRisk: null,
            });
            return;
          }
          if (err.killed === true || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM') {
            finish({
              attempted: true,
              forced: true,
              killExit: 'ETIMEDOUT',
              timedOut: true,
              notFound: false,
              residualRisk: 'kill_timeout',
            });
            return;
          }
          finish({
            attempted: true,
            forced: true,
            killExit: numericCode !== null ? numericCode : (typeof err.code === 'string' ? err.code : 'ERROR'),
            timedOut: false,
            notFound: false,
            residualRisk: 'kill_failed',
          });
        },
      );
    } catch (err) {
      finish({
        attempted: true,
        forced: true,
        killExit: typeof err?.code === 'string' ? err.code : 'SPAWN_ERROR',
        timedOut: false,
        notFound: false,
        residualRisk: 'kill_failed',
      });
    }
  });
}

function sendPosixGroupSignal(pid, signal, killFn) {
  const killer = killFn || ((targetPid, sig) => process.kill(targetPid, sig));
  try {
    killer(-pid, signal);
    return { ok: true, notFound: false, code: null };
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { ok: false, notFound: true, code: 'ESRCH' };
    }
    return { ok: false, notFound: false, code: typeof err?.code === 'string' ? err.code : 'KILL_ERROR' };
  }
}

/**
 * 强停本实例仍存活的进程树（原进程已退绝不再按 PID 追杀）。
 */
export async function terminateProcessTree(
  child,
  {
    pid = child?.pid ?? null,
    platform = process.platform,
    timeoutMs = DEFAULT_FORCE_KILL_BUDGET_MS,
    execFileFn = defaultExecFile,
    posixGraceMs = POSIX_SIGTERM_GRACE_MS,
    killFn = null,
    isExitSeen = null,
    waitExitFn = null,
    deadlineMonoMs = null,
    nowFn = () => performance.now(),
  } = {},
) {
  const exitedAlready =
    typeof isExitSeen === 'function'
      ? Boolean(isExitSeen())
      : Boolean(!child || child.exitCode !== null || child.signalCode !== null);
  if (exitedAlready) {
    return {
      attempted: false,
      forced: false,
      killExit: null,
      timedOut: false,
      notFound: true,
      residualRisk: null,
    };
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      attempted: false,
      forced: false,
      killExit: null,
      timedOut: false,
      notFound: false,
      residualRisk: 'invalid_pid',
    };
  }

  const computeRemain = (cap) => {
    const base = toPositiveMs(cap, DEFAULT_FORCE_KILL_BUDGET_MS);
    if (!Number.isFinite(deadlineMonoMs)) return base;
    return Math.max(0, Math.min(base, Math.floor(deadlineMonoMs - nowFn())));
  };

  const effTimeout = Math.max(1, computeRemain(timeoutMs));

  if (platform === 'win32') {
    const tkRes = await runTaskkillAsync(pid, effTimeout, execFileFn);
    const stillAlive =
      typeof isExitSeen === 'function'
        ? !isExitSeen()
        : Boolean(child && child.exitCode === null && child.signalCode === null);
    if (stillAlive && (tkRes.timedOut || tkRes.residualRisk === 'kill_failed')) {
      try { child?.kill?.(); } catch {}
    }
    return tkRes;
  }

  // POSIX：向独立进程组 (-pgid) 先发 SIGTERM，宽限 500ms 后必要时再发 SIGKILL
  const termRes = sendPosixGroupSignal(pid, 'SIGTERM', killFn);
  if (termRes.notFound) {
    return {
      attempted: true,
      forced: true,
      killExit: 'ESRCH',
      timedOut: false,
      notFound: true,
      residualRisk: null,
    };
  }
  if (!termRes.ok) {
    try { child?.kill?.('SIGTERM'); } catch {}
  }

  const graceWait = Math.min(toPositiveMs(posixGraceMs, POSIX_SIGTERM_GRACE_MS), computeRemain(timeoutMs));
  let exitedAfterTerm = false;
  if (typeof waitExitFn === 'function') {
    exitedAfterTerm = await waitExitFn(graceWait);
  } else {
    exitedAfterTerm = await waitEventWithTimeout(
      () => (typeof isExitSeen === 'function' ? Boolean(isExitSeen()) : Boolean(child.exitCode !== null || child.signalCode !== null)),
      (cb) => {
        if (!child || typeof child.once !== 'function') return () => {};
        child.once('exit', cb);
        return () => (child.off ?? child.removeListener)?.call(child, 'exit', cb);
      },
      graceWait,
    );
  }
  if (exitedAfterTerm) {
    return {
      attempted: true,
      forced: true,
      killExit: 'SIGTERM',
      timedOut: false,
      notFound: false,
      residualRisk: null,
    };
  }

  const killRes = sendPosixGroupSignal(pid, 'SIGKILL', killFn);
  if (!killRes.ok && !killRes.notFound) {
    try { child?.kill?.('SIGKILL'); } catch {}
  }
  return {
    attempted: true,
    forced: true,
    killExit: killRes.notFound ? 'ESRCH' : (killRes.ok ? 'SIGKILL' : killRes.code),
    timedOut: false,
    notFound: killRes.notFound,
    residualRisk: killRes.ok || killRes.notFound ? null : 'kill_failed',
  };
}

function destroyChildStreamsSafely(child) {
  if (!child) return;
  for (const name of ['stdin', 'stdout', 'stderr']) {
    const stream = child[name];
    if (stream && typeof stream.destroy === 'function') {
      try { stream.destroy(); } catch {}
    }
  }
}

/**
 * 托管纯 Node 子进程并同步注册 error/spawn/exit/close 事件，提供单次幂等 8s 四阶段 stop() 与诚实 stopEvidence。
 */
export function spawnManagedProcess({
  exe,
  args = [],
  cwd,
  env,
  stdio = ['pipe', 'pipe', 'pipe'],
  windowsHide = true,
  windowsVerbatimArguments = false,
  instanceId = null,
  platform = process.platform,
  spawnFn = defaultSpawn,
  execFileFn = defaultExecFile,
  killFn = null,
  posixGraceMs = POSIX_SIGTERM_GRACE_MS,
  nowFn = () => performance.now(),
  clock = () => Date.now(),
}) {
  if (typeof exe !== 'string' || exe.trim().length === 0) {
    throw new Error('[process-tree] exe 必须是非空字符串');
  }

  const resolvedInstanceId =
    typeof instanceId === 'string' && instanceId.trim().length > 0
      ? instanceId.trim()
      : `proc-${process.pid}-${crypto.randomUUID()}`;

  const spawnOptions = {
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    stdio,
    windowsHide: Boolean(windowsHide),
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    // POSIX 启用独立进程组，便于 -pgid 组停稳；Windows 使用 taskkill /T /F
    detached: platform !== 'win32',
  };

  let child = null;
  let spawnObserved = false;
  let spawnObservedAt = null;
  let spawnError = null;
  let pid = null;
  let exitSeen = false;
  let closeSeen = false;
  let forcedStreamDestroy = false;
  let exitCode = null;
  let signalCode = null;
  let sending = false;
  let endTurnReceived = false;
  let protocolCancelled = false;
  let protocolStopOverride = null;
  let forced = false;
  let killExit = null;
  let lastKillResult = null;
  let stopRequested = false;
  let firstStopCause = null;
  let stopPromise = null;
  let finalizeResolve = null;
  const finalizePromise = new Promise((resolve) => {
    finalizeResolve = resolve;
  });
  let finalized = false;

  const exitListeners = new Set();
  const closeListeners = new Set();
  const notifyExit = () => {
    for (const fn of [...exitListeners]) {
      try { fn(); } catch {}
    }
    exitListeners.clear();
  };
  const notifyClose = () => {
    for (const fn of [...closeListeners]) {
      try { fn(); } catch {}
    }
    closeListeners.clear();
  };

  try {
    child = spawnFn(exe, args, spawnOptions);
  } catch (err) {
    spawnError = err instanceof Error ? err : new Error(String(err || 'spawn failed'));
  }

  if (child) {
    if (Number.isInteger(child.pid) && child.pid > 0) {
      pid = child.pid;
      spawnObserved = true;
      spawnObservedAt = clock();
    }

    const onSpawn = () => {
      if (Number.isInteger(child.pid) && child.pid > 0) {
        pid = child.pid;
      }
      spawnObserved = true;
      if (spawnObservedAt === null) spawnObservedAt = clock();
    };
    const onError = (err) => {
      if (!spawnError) {
        spawnError = err instanceof Error ? err : new Error(String(err || 'spawn error'));
      }
      if (!spawnObserved && !Number.isInteger(child.pid)) {
        // 明确启动失败（未建立 PID）：释放等待者
        notifyExit();
        notifyClose();
      }
    };
    const onExit = (code, signal) => {
      exitSeen = true;
      exitCode = code ?? child.exitCode ?? null;
      signalCode = signal ?? child.signalCode ?? null;
      notifyExit();
    };
    const onClose = (code, signal) => {
      if (!exitSeen && (child.exitCode !== null || child.signalCode !== null || code !== null || signal !== null)) {
        exitSeen = true;
        exitCode = code ?? child.exitCode ?? null;
        signalCode = signal ?? child.signalCode ?? null;
        notifyExit();
      }
      // 主动销毁管道导致的 close 不计为自然闭合
      if (!forcedStreamDestroy) {
        closeSeen = true;
      }
      notifyClose();
    };

    child.once?.('spawn', onSpawn);
    child.on?.('error', onError);
    child.once?.('exit', onExit);
    child.once?.('close', onClose);

    // 若同步测试桩在构造时已处于退出态，立即同步捕获
    if (child.exitCode !== null || child.signalCode !== null) {
      exitSeen = true;
      exitCode = child.exitCode ?? null;
      signalCode = child.signalCode ?? null;
    }
  }

  function hasSpawnedProcess() {
    return Boolean(child && (spawnObserved || (Number.isInteger(pid) && pid > 0)));
  }

  function waitExit(timeoutMs) {
    return waitEventWithTimeout(
      () => exitSeen || !hasSpawnedProcess(),
      (cb) => {
        exitListeners.add(cb);
        return () => exitListeners.delete(cb);
      },
      timeoutMs,
    );
  }

  function waitClose(timeoutMs) {
    return waitEventWithTimeout(
      () => closeSeen || !hasSpawnedProcess(),
      (cb) => {
        closeListeners.add(cb);
        return () => closeListeners.delete(cb);
      },
      timeoutMs,
    );
  }

  function computeProtocolStop(cancelAttempted) {
    if (endTurnReceived || protocolCancelled) return true;
    if (protocolStopOverride !== null) return protocolStopOverride;
    if (cancelAttempted) return false;
    return null;
  }

  function computeResidualRisk() {
    if (!hasSpawnedProcess()) return null;
    if (forced) {
      if (lastKillResult?.timedOut || killExit === 'ETIMEDOUT') return 'kill_timeout';
      if (!exitSeen) return 'process_still_alive';
      if (!closeSeen) return 'pipe_open_after_exit';
      if (lastKillResult?.residualRisk) return lastKillResult.residualRisk;
      return 'descendants_unverified';
    }
    if (!exitSeen) return 'process_still_alive';
    if (!closeSeen) return 'pipe_open_after_exit';
    return false;
  }

  function buildEvidence(cancelAttempted = false) {
    const spawned = hasSpawnedProcess();
    return makeStopEvidence({
      protocolStop: computeProtocolStop(cancelAttempted),
      forced: spawned ? forced : null,
      killExit,
      exitSeen: spawned ? exitSeen : null,
      closeSeen: spawned ? closeSeen : null,
      residualRisk: computeResidualRisk(),
    });
  }

  function finishFinalize(evidence) {
    if (!finalized) {
      finalized = true;
      finalizeResolve(evidence);
    }
    return evidence;
  }

  function stop({
    cause = null,
    totalBudgetMs = DEFAULT_STOP_BUDGET_MS,
    gracefulBudgetMs = DEFAULT_GRACEFUL_BUDGET_MS,
    forceKillBudgetMs = DEFAULT_FORCE_KILL_BUDGET_MS,
    cleanupBudgetMs = DEFAULT_CLEANUP_BUDGET_MS,
    sendProtocolCancel = null,
    waitProtocolStop = null,
    closeGraceful = null,
    skipGracefulWait = false,
  } = {}) {
    stopRequested = true;
    if (!firstStopCause && cause) firstStopCause = cause;
    if (stopPromise) return stopPromise;

    stopPromise = (async () => {
      const budget = createStopBudget({
        totalBudgetMs,
        gracefulBudgetMs: skipGracefulWait ? 0 : gracefulBudgetMs,
        forceKillBudgetMs,
        cleanupBudgetMs,
        nowFn,
      });

      if (!hasSpawnedProcess()) {
        return finishFinalize(buildEvidence(false));
      }

      let cancelAttempted = false;

      // 阶段 1：优雅取消（默认 <= 4s）
      // 一旦 endTurnReceived 锁存，不再发 session/cancel
      if (!endTurnReceived && !exitSeen && !skipGracefulWait && typeof sendProtocolCancel === 'function') {
        const didSend = await Promise.resolve().then(() => sendProtocolCancel()).catch(() => false);
        cancelAttempted = Boolean(didSend);
        if (cancelAttempted && typeof waitProtocolStop === 'function') {
          const waitProtoMs = budget.gracefulRemainingMs();
          if (waitProtoMs > 0) {
            let protoTimer = null;
            try {
              await Promise.race([
                Promise.resolve().then(() => waitProtocolStop(waitProtoMs)).catch(() => {}),
                new Promise((resolve) => {
                  protoTimer = setTimeout(resolve, waitProtoMs);
                }),
              ]);
            } finally {
              if (protoTimer !== null) {
                clearTimeout(protoTimer);
                protoTimer = null;
              }
            }
          }
        }
      }

      if (typeof closeGraceful === 'function') {
        const closeStepMs = budget.gracefulRemainingMs();
        try {
          await Promise.resolve(closeGraceful(closeStepMs));
        } catch {}
      } else if (child?.stdin && typeof child.stdin.end === 'function') {
        try { child.stdin.end(); } catch {}
      }

      // 在优雅预算内等待自然退出与管道自然闭合
      if (!skipGracefulWait && (!exitSeen || !closeSeen)) {
        const gMs = budget.gracefulRemainingMs();
        if (gMs > 0) {
          await Promise.all([
            exitSeen ? Promise.resolve(true) : waitExit(gMs),
            closeSeen ? Promise.resolve(true) : waitClose(gMs),
          ]);
        }
      }

      // 阶段 2：强杀观察（默认 <= 3s；原进程已退不再按 PID 追杀）
      if (!exitSeen) {
        const killBudget = Math.max(1, budget.forceKillRemainingMs());
        const killRes = await terminateProcessTree(child, {
          pid,
          platform,
          timeoutMs: killBudget,
          execFileFn,
          posixGraceMs,
          killFn,
          isExitSeen: () => exitSeen,
          waitExitFn: waitExit,
          deadlineMonoMs: budget.deadlineMonoMs - budget.cleanupBudgetMs,
          nowFn,
        });
        if (killRes.attempted) {
          forced = true;
          killExit = killRes.killExit;
          lastKillResult = killRes;
        }
        const postKillExitMs = budget.forceKillRemainingMs();
        if (!exitSeen && postKillExitMs > 0) {
          await waitExit(postKillExitMs);
        }
      }

      // 若原进程已退但管道未闭合，在剩余强杀/收尾观察预算内等待自然 close
      if (exitSeen && !closeSeen) {
        const pipeObsMs = budget.forceKillRemainingMs();
        if (pipeObsMs > 0) {
          await waitClose(pipeObsMs);
        }
      }

      // 阶段 3：收尾（默认 <= 1s）
      if (!closeSeen) {
        const cleanupMs = budget.cleanupRemainingMs();
        if (cleanupMs > 0) {
          await waitClose(cleanupMs);
        }
      }
      if (!closeSeen) {
        // 超过总预算主动销毁流，但标记 forcedStreamDestroy=true 确保 closeSeen 维持 false
        forcedStreamDestroy = true;
        destroyChildStreamsSafely(child);
      }

      // 阶段 4：诚实停机证据
      return finishFinalize(buildEvidence(cancelAttempted));
    })();

    return stopPromise;
  }

  return {
    child,
    get pid() {
      return pid;
    },
    instanceId: resolvedInstanceId,
    get spawnObservedAt() {
      return spawnObservedAt;
    },
    hasSpawned: hasSpawnedProcess,
    getSpawnError: () => spawnError,
    isExitSeen: () => exitSeen,
    isCloseSeen: () => closeSeen,
    isSending: () => sending,
    isEndTurnReceived: () => endTurnReceived,
    isStopRequested: () => stopRequested,
    getFirstStopCause: () => firstStopCause,
    getExitInfo: () => ({ exitSeen, closeSeen, exitCode, signalCode }),
    getStopEvidence: () => buildEvidence(false),
    finalizePromise,
    markSending() {
      sending = true;
    },
    markEndTurnReceived() {
      endTurnReceived = true;
      protocolStopOverride = true;
    },
    markProtocolCancelled() {
      protocolCancelled = true;
      protocolStopOverride = true;
    },
    markProtocolStop(ok) {
      if (typeof ok === 'boolean') protocolStopOverride = ok;
    },
    waitExit,
    waitClose,
    stop,
    dispose(opts) {
      return stop({ cause: opts?.cause || 'disposed', ...opts });
    },
  };
}
