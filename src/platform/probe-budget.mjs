// 平台层公共探测预算原语：收敛截止时间/取消分类、有界异步 FS 操作、可取消 execFile 执行与错误码提取。

/**
 * 提取安全的探测错误码（仅放行大写 ASCII 标识符，否则归一为 PROBE_ERROR）。
 */
export function sanitizeProbeErrorCode(err) {
  const raw = typeof err?.code === 'string' ? err.code : '';
  return /^[A-Z][A-Z0-9_]{1,31}$/.test(raw) ? raw : 'PROBE_ERROR';
}

/**
 * 识别超时类错误（ETIMEDOUT、SIGTERM 或 killed=true）。
 */
export function isTimeoutError(err) {
  return err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM' || err?.killed === true;
}

/**
 * 判定当前探测预算是否到期或已被 AbortSignal 中止（预算到期优先于 signal.aborted）。
 */
export function classifyBudgetAbort(deadline, clock = () => Date.now(), signal = null) {
  const deadlineExpired = Number.isFinite(deadline) && Math.floor(deadline - clock()) <= 0;
  if (deadlineExpired) {
    return { timedOut: true, aborted: false };
  }
  if (signal?.aborted) {
    return { timedOut: false, aborted: true };
  }
  return null;
}

/**
 * 创建总截止时间预算对象，供有界 FS 与子进程探测共享（totalTimeoutMs 为空/非正数时仅受 signal 约束）。
 */
export function createProbeBudget({
  totalTimeoutMs = null,
  signal = null,
  clock = () => Date.now(),
} = {}) {
  const deadline = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? clock() + Math.floor(totalTimeoutMs)
    : null;
  return {
    deadline,
    signal,
    clock,
    remainingMs() {
      return Number.isFinite(deadline) ? Math.floor(deadline - clock()) : Infinity;
    },
    exhausted() {
      return Number.isFinite(deadline) && Math.floor(deadline - clock()) <= 0;
    },
    stopReason() {
      return classifyBudgetAbort(deadline, clock, signal);
    },
  };
}

/**
 * 在给定剩余毫秒预算与可选 AbortSignal 下执行异步回调，结算时可靠清理定时器与 abort 监听器。
 */
export function callWithBudgetAndSignal(fn, { remainingMs = Infinity, signal = null } = {}) {
  if (Number.isFinite(remainingMs) && remainingMs <= 0) {
    return Promise.resolve({ timedOut: true, aborted: false, value: undefined, error: null });
  }
  if (signal?.aborted) {
    return Promise.resolve({ timedOut: false, aborted: true, value: undefined, error: null });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const onAbort = () => finish({ timedOut: false, aborted: true, value: undefined, error: null });
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(res);
    };
    if (Number.isFinite(remainingMs)) {
      timer = setTimeout(() => {
        finish({ timedOut: true, aborted: false, value: undefined, error: null });
      }, Math.max(1, remainingMs));
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve()
      .then(fn)
      .then(
        (value) => finish({ timedOut: false, aborted: false, value, error: null }),
        (error) => finish({ timedOut: false, aborted: false, value: undefined, error }),
      );
  });
}

/**
 * 在可选 deadline / AbortSignal 下执行异步 FS 操作（两者均未设置时跳过定时器开销）。
 */
export function callBoundedFsOp(fn, { deadline = null, clock = () => Date.now(), signal = null } = {}) {
  if (!Number.isFinite(deadline) && !signal) {
    return Promise.resolve()
      .then(fn)
      .then(
        (value) => ({ timedOut: false, aborted: false, value, error: null }),
        (error) => ({ timedOut: false, aborted: false, value: undefined, error }),
      );
  }
  const remainingMs = Number.isFinite(deadline) ? Math.floor(deadline - clock()) : Infinity;
  return callWithBudgetAndSignal(fn, { remainingMs, signal });
}

/**
 * 统一判定有界 FS 异步操作结果是否因预算到期、底层 ETIMEDOUT 或 AbortSignal/ABORT_ERR 中止。
 */
export function classifyFsOpStop(res, { deadline = null, clock = () => Date.now(), signal = null } = {}) {
  if (res?.timedOut || res?.aborted) {
    const deadlineExpired = Boolean(res.timedOut) || (Number.isFinite(deadline) && Math.floor(deadline - clock()) <= 0);
    return { timedOut: deadlineExpired, aborted: !deadlineExpired };
  }
  if (res?.error && isTimeoutError(res.error)) {
    return { timedOut: true, aborted: false };
  }
  const budgetStop = classifyBudgetAbort(deadline, clock, signal);
  if (budgetStop) return budgetStop;
  if (res?.error?.code === 'ABORT_ERR') {
    return { timedOut: false, aborted: true };
  }
  return null;
}

function toUtf8String(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '');
}

function classifyExecFileError(err, stdout, { deadline, clock, signal }) {
  if (isTimeoutError(err)) {
    return { status: null, stdout: '', timedOut: true, aborted: false, errorCode: 'ETIMEDOUT', error: err };
  }
  const stop = classifyBudgetAbort(deadline, clock, signal);
  if (stop) {
    return {
      status: null,
      stdout: '',
      timedOut: stop.timedOut,
      aborted: stop.aborted,
      errorCode: stop.timedOut ? 'ETIMEDOUT' : 'ABORTED',
      error: err,
    };
  }
  if (err?.code === 'ABORT_ERR') {
    return { status: null, stdout: '', timedOut: false, aborted: true, errorCode: 'ABORTED', error: err };
  }
  const numericCode = typeof err?.status === 'number'
    ? err.status
    : typeof err?.code === 'number'
      ? err.code
      : null;
  if (numericCode !== null) {
    return {
      status: numericCode,
      stdout: toUtf8String(stdout),
      timedOut: false,
      aborted: false,
      errorCode: null,
      error: err,
    };
  }
  return {
    status: null,
    stdout: '',
    timedOut: false,
    aborted: false,
    errorCode: sanitizeProbeErrorCode(err),
    error: err,
  };
}

/**
 * 在预算与可选 AbortSignal 下受控执行 execFile，可靠清理计时器/abort 监听器并保留退出码与系统错误码。
 */
export function runBoundedExecFileAsync(
  file,
  args,
  {
    cwd,
    env,
    execFileFn,
    deadline = null,
    maxTimeoutMs = null,
    clock = () => Date.now(),
    signal = null,
    encoding = 'utf8',
    windowsHide = true,
  } = {},
) {
  const initialStop = classifyBudgetAbort(deadline, clock, signal);
  if (initialStop) {
    return Promise.resolve({
      status: null,
      stdout: '',
      timedOut: initialStop.timedOut,
      aborted: initialStop.aborted,
      errorCode: initialStop.timedOut ? 'ETIMEDOUT' : 'ABORTED',
      error: null,
    });
  }

  const remainingMs = Number.isFinite(deadline) ? Math.floor(deadline - clock()) : Infinity;
  const hasMax = Number.isFinite(maxTimeoutMs) && maxTimeoutMs > 0;
  const effectiveTimeoutMs = hasMax
    ? Math.min(Math.floor(maxTimeoutMs), Math.max(1, remainingMs))
    : (Number.isFinite(deadline) ? Math.max(1, remainingMs) : null);

  const opts = {
    cwd,
    ...(env ? { env } : {}),
    encoding,
    windowsHide,
    ...(effectiveTimeoutMs !== null ? { timeout: effectiveTimeoutMs } : {}),
  };

  return new Promise((resolve) => {
    let settled = false;
    let cancelled = false;
    let child = null;
    let timer = null;
    const terminateChild = () => {
      try { child?.kill?.('SIGTERM'); } catch {}
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(outcome);
    };
    const onAbort = () => {
      cancelled = true;
      terminateChild();
      const deadlineExpired = Number.isFinite(deadline) && Math.floor(deadline - clock()) <= 0;
      finish({
        status: null,
        stdout: '',
        timedOut: deadlineExpired,
        aborted: !deadlineExpired,
        errorCode: deadlineExpired ? 'ETIMEDOUT' : 'ABORTED',
        error: null,
      });
    };
    if (effectiveTimeoutMs !== null) {
      timer = setTimeout(() => {
        cancelled = true;
        terminateChild();
        finish({
          status: null,
          stdout: '',
          timedOut: true,
          aborted: false,
          errorCode: 'ETIMEDOUT',
          error: null,
        });
      }, effectiveTimeoutMs);
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      child = execFileFn(file, args, opts, (err, stdout) => {
        if (!err) {
          finish({
            status: 0,
            stdout: toUtf8String(stdout),
            timedOut: false,
            aborted: false,
            errorCode: null,
            error: null,
          });
          return;
        }
        finish(classifyExecFileError(err, stdout, { deadline, clock, signal }));
      });
      if (cancelled && child) {
        terminateChild();
      }
    } catch (err) {
      finish(classifyExecFileError(err, '', { deadline, clock, signal }));
    }
  });
}
