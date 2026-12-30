// tests/support/test-process.ts — 子进程有界等待/强杀兜底、懒启 Sidecar 停稳、两阶段清理与流式 UTF-8 stdio JSON-RPC 客户端

import assert from 'node:assert/strict';
import {
  execFile,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { tryAcquireSidecarKernelMutex } from '@ovsr/platform';
import { rmTempDirSafe, type RmTempDirSafeOptions } from './test-fs.ts';
import {
  TestTimeoutError,
  createUtf8LineSplitter,
  waitUntil,
  type TestTimeoutKind,
} from './test-wait.ts';

const DEFAULT_CLEANUP_TIMEOUT_MS = 4_000;
const DEFAULT_CLOSE_GRACE_MS = 250;
const DEFAULT_PRE_LOCK_PROBE_MS = 1_500;
const DEFAULT_SIDECAR_STOP_TIMEOUT_MS = 8_000;
const DEFAULT_RPC_TIMEOUT_MS = 25_000;
const DEFAULT_RPC_HEADROOM_MS = 10_000;
const DEFAULT_RPC_CLOSE_GRACE_MS = 2_000;
const DEFAULT_MAX_STDERR_CHARS = 2_000;

export type TaskkillRunnerResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly exitCode?: number | null;
      readonly error?: unknown;
    };

export type TaskkillRunner = (pid: number, timeoutMs: number) => Promise<TaskkillRunnerResult>;

export interface WaitForChildExitOptions {
  readonly kind?: TestTimeoutKind;
  readonly label?: string;
  readonly waitForClose?: boolean;
  readonly destroyStreamsOnExit?: boolean;
  readonly closeGraceMs?: number;
}

export interface WaitForChildExitResult {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly closeSeen: boolean;
}

export interface WaitForPidExitOptions {
  readonly intervalMs?: number;
  readonly kind?: TestTimeoutKind;
  readonly label?: string;
}

export interface KillChildOptions {
  readonly timeoutMs?: number;
  readonly taskkillTimeoutMs?: number;
  readonly closeGraceMs?: number;
  readonly kind?: TestTimeoutKind;
  readonly label?: string;
  readonly platform?: NodeJS.Platform;
  readonly taskkillRunner?: TaskkillRunner;
}

export interface KillChildResult extends WaitForChildExitResult {
  readonly killed: boolean;
  readonly usedFallbackKill: boolean;
}

export interface KillPidOptions {
  readonly timeoutMs?: number;
  readonly taskkillTimeoutMs?: number;
  readonly intervalMs?: number;
  readonly kind?: TestTimeoutKind;
  readonly label?: string;
  readonly platform?: NodeJS.Platform;
  readonly taskkillRunner?: TaskkillRunner;
}

export interface KillPidResult {
  readonly killed: boolean;
  readonly usedFallbackKill: boolean;
}

export interface StopDetachedSidecarOptions {
  readonly knownPid?: number | null;
  /** 是否可能已触发懒启（默认 true 按 Fail-Closed 启用预持锁探测窗；仅在确认未发 tools/call 时传 false）。 */
  readonly lazyStartAttempted?: boolean;
  readonly preLockProbeMs?: number;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly taskkillRunner?: TaskkillRunner;
}

export interface StopDetachedSidecarResult {
  readonly status: 'stopped' | 'not_started';
  readonly pid: number | null;
}

export interface TeardownOptions {
  readonly stopProcesses?: readonly (() => Promise<unknown> | unknown)[];
  readonly removeDirs?: readonly string[];
  readonly rmOptions?: RmTempDirSafeOptions;
}

export interface RpcToolResult {
  readonly isError?: boolean;
  readonly structuredContent: {
    readonly ok: boolean;
    readonly data?: unknown;
    readonly error?: Record<string, unknown>;
  };
}

export interface StdioJsonRpcClientOptions {
  readonly defaultTimeoutMs?: number;
  readonly headroomMs?: number;
  readonly closeGraceMs?: number;
  readonly closeKillTimeoutMs?: number;
  readonly maxStderrChars?: number;
  readonly rootsResponder?: () => readonly { readonly uri: string; readonly name?: string }[];
}

export interface StdioJsonRpcClient {
  send(payload: Record<string, unknown>): void;
  waitResponse(id: number, timeoutMs?: number): Promise<Record<string, unknown>>;
  callToolRaw(
    id: number,
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  callTool(
    id: number,
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<RpcToolResult>;
  setRootsResponder(fn: () => readonly { readonly uri: string; readonly name?: string }[]): void;
  hasSentToolCall(): boolean;
  close(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateBudgetMs(timeoutMs: number, fnName: string): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`${fnName} timeoutMs 必须为非负有限数，实得：${String(timeoutMs)}`);
  }
  return timeoutMs;
}

/** 双态退出判定：正常退出（exitCode）与信号退出（signalCode）均视为已退出。 */
function isChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function allStdioClosed(child: ChildProcess): boolean {
  const streams = child.stdio ?? [];
  for (const s of streams) {
    if (!s) continue;
    const streamLike = s as { readonly destroyed?: boolean; readonly closed?: boolean };
    if (!streamLike.destroyed && streamLike.closed !== true) {
      return false;
    }
  }
  return true;
}

function destroyChildStreams(child: ChildProcess): void {
  for (const s of child.stdio ?? []) {
    if (!s) continue;
    try {
      const destroyable = s as { destroy?: () => void };
      destroyable.destroy?.();
    } catch {
      // 忽略管道销毁错误
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // ESRCH 表示进程不存在；EPERM 等非缺失错误按存活处理（Fail-Closed）
    return code !== 'ESRCH';
  }
}

function defaultRunTaskkill(pid: number, timeoutMs: number): Promise<TaskkillRunnerResult> {
  return new Promise((resolve) => {
    const budget = Math.max(1, Math.floor(timeoutMs));
    try {
      const proc = execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        {
          windowsHide: true,
          timeout: budget,
          killSignal: 'SIGKILL',
        },
        (err) => {
          if (!err) {
            resolve({ ok: true });
            return;
          }
          const execErr = err as NodeJS.ErrnoException & {
            killed?: boolean;
            code?: number | string;
          };
          if (execErr.killed === true) {
            resolve({ ok: false, timedOut: true, exitCode: null, error: err });
            return;
          }
          if (typeof execErr.code === 'number') {
            resolve({ ok: false, timedOut: false, exitCode: execErr.code, error: err });
            return;
          }
          resolve({ ok: false, timedOut: false, exitCode: null, error: err });
        },
      );
      proc.stdin?.end();
    } catch (error) {
      resolve({ ok: false, timedOut: false, exitCode: null, error });
    }
  });
}

/** 对 taskkill 调用再套一层本地超时竞争并吸收同步抛错/reject，防止跳过 SIGKILL 降级。 */
async function runTaskkillBounded(
  runner: TaskkillRunner,
  pid: number,
  timeoutMs: number,
): Promise<TaskkillRunnerResult> {
  const budget = Math.max(1, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const taskPromise = Promise.resolve()
    .then(() => runner(pid, budget))
    .catch((error: unknown): TaskkillRunnerResult => ({
      ok: false,
      timedOut: false,
      exitCode: null,
      error,
    }));

  const timeoutPromise = new Promise<TaskkillRunnerResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, timedOut: true, exitCode: null });
    }, budget);
  });

  try {
    return await Promise.race([taskPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function rethrowWithFullBudget(err: unknown, fullTimeoutMs: number, label: string): never {
  if (err instanceof TestTimeoutError) {
    throw new TestTimeoutError(err.kind, fullTimeoutMs, label, { cause: err.cause });
  }
  throw err;
}

/**
 * 有界等待 ChildProcess 退出并收敛 stdio close：
 * - 以 exitCode !== null || signalCode !== null 双态识别已退出；
 * - 若已退出且 stdio 均已关闭，立即返回（绝不再等不会重发的 exit/close）；
 * - destroyStreamsOnExit=true 时，在 exit 后最多等待 closeGraceMs 观察自然 close，超时主动销毁残留管道避免挂起；
 * - 超时必抛 TestTimeoutError（默认 kind='cleanup'）。
 */
export async function waitForChildExit(
  child: ChildProcess | undefined | null,
  timeoutMs: number = DEFAULT_CLEANUP_TIMEOUT_MS,
  options: WaitForChildExitOptions = {},
): Promise<WaitForChildExitResult> {
  const budgetMs = validateBudgetMs(timeoutMs, 'waitForChildExit');
  if (!child) {
    return { exitCode: null, signalCode: null, closeSeen: true };
  }
  const kind = options.kind ?? 'cleanup';
  const label = options.label ?? `等待子进程 PID=${String(child.pid ?? 'unknown')} 退出`;
  const waitForClose = options.waitForClose !== false;
  const destroyStreamsOnExit = options.destroyStreamsOnExit === true;
  const closeGraceMs = Math.max(0, options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS);

  const snapshot = (closeSeen: boolean): WaitForChildExitResult => ({
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    closeSeen,
  });

  if (isChildExited(child) && (!waitForClose || allStdioClosed(child))) {
    return snapshot(allStdioClosed(child));
  }

  const deadline = Date.now() + budgetMs;

  // 第一阶段：等待 exit（或 spawn 失败无 pid 时的 close）
  if (!isChildExited(child)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new TestTimeoutError(kind, budgetMs, label);
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('exit', onExit);
        child.off('close', onClose);
        if (err) reject(err);
        else resolve();
      };
      const onExit = () => finish();
      const onClose = () => {
        if (isChildExited(child) || child.pid === undefined) {
          finish();
        }
      };
      const timer = setTimeout(() => {
        if (isChildExited(child)) finish();
        else finish(new TestTimeoutError(kind, budgetMs, label));
      }, remaining);
      child.once('exit', onExit);
      child.once('close', onClose);
    });
  }

  if (!waitForClose || allStdioClosed(child)) {
    return snapshot(allStdioClosed(child));
  }

  // 第二阶段：等待自然 close；若允许销毁残留管道，则给自然 close 一个短宽限期后主动销毁
  const waitCloseOnce = async (waitMs: number): Promise<boolean> => {
    if (allStdioClosed(child)) return true;
    if (waitMs <= 0) return false;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (closed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('close', onClose);
        resolve(closed);
      };
      const onClose = () => finish(true);
      const timer = setTimeout(() => finish(allStdioClosed(child)), waitMs);
      child.once('close', onClose);
    });
  };

  if (destroyStreamsOnExit) {
    const graceRemaining = Math.min(closeGraceMs, Math.max(0, deadline - Date.now()));
    if (await waitCloseOnce(graceRemaining)) {
      return snapshot(true);
    }
    destroyChildStreams(child);
    const afterDestroy = Math.max(0, deadline - Date.now());
    const closedAfterDestroy = await waitCloseOnce(afterDestroy);
    return snapshot(closedAfterDestroy);
  }

  const remainingForClose = Math.max(0, deadline - Date.now());
  if (await waitCloseOnce(remainingForClose)) {
    return snapshot(true);
  }
  throw new TestTimeoutError(kind, budgetMs, `${label}（stdout/stderr close 未收敛）`);
}

/** 有界轮询独立 PID 退出直至 ESRCH（EPERM 视为仍存活），超时必抛 TestTimeoutError。 */
export async function waitForPidExit(
  pid: number | undefined | null,
  timeoutMs: number = DEFAULT_CLEANUP_TIMEOUT_MS,
  options: WaitForPidExitOptions = {},
): Promise<void> {
  const budgetMs = validateBudgetMs(timeoutMs, 'waitForPidExit');
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  await waitUntil(() => !isPidAlive(pid), {
    timeoutMs: budgetMs,
    intervalMs: options.intervalMs ?? 25,
    kind: options.kind ?? 'cleanup',
    label: options.label ?? `等待 PID ${pid} 退出`,
  });
}

/**
 * 安全强杀并有界等待 ChildProcess 退出与 stdio close 收敛：
 * - 先双态核验 exitCode / signalCode，已退出绝不重复发杀（防 PID 复用误杀）；
 * - Windows 优先经 taskkill /PID <pid> /T /F（windowsHide: true + 有界 timeout），失败/非零/超时立即降级 child.kill('SIGKILL')；
 * - POSIX 直接发送 SIGKILL；
 * - 超时必抛 TestTimeoutError（默认 kind='cleanup'）。
 */
export async function killAndWaitChild(
  child: ChildProcess | undefined | null,
  options: KillChildOptions = {},
): Promise<KillChildResult> {
  const timeoutMs = validateBudgetMs(options.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS, 'killAndWaitChild');
  if (!child) {
    return {
      killed: false,
      exitCode: null,
      signalCode: null,
      closeSeen: true,
      usedFallbackKill: false,
    };
  }
  const kind = options.kind ?? 'cleanup';
  const label = options.label ?? `强杀并等待子进程 PID=${String(child.pid ?? 'unknown')} 退出`;
  const platform = options.platform ?? process.platform;
  const taskkillRunner = options.taskkillRunner ?? defaultRunTaskkill;

  if (isChildExited(child)) {
    const res = await waitForChildExit(child, timeoutMs, {
      kind,
      label,
      destroyStreamsOnExit: true,
      closeGraceMs: options.closeGraceMs,
    });
    return { ...res, killed: false, usedFallbackKill: false };
  }

  const deadline = Date.now() + timeoutMs;
  const pid = child.pid;
  let usedFallbackKill = false;

  if (platform === 'win32' && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
    const remainingBeforeKill = Math.max(1, deadline - Date.now());
    const tkBudget = Math.max(
      1,
      Math.min(
        options.taskkillTimeoutMs ?? Math.max(1, Math.floor(timeoutMs / 2)),
        remainingBeforeKill,
      ),
    );
    const tkResult = await runTaskkillBounded(taskkillRunner, pid, tkBudget);
    if (!tkResult.ok && !isChildExited(child)) {
      usedFallbackKill = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // 子进程可能已在并发窗口退出
      }
    }
  } else if (!isChildExited(child)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 子进程可能已在并发窗口退出
    }
  }

  const remaining = Math.max(0, deadline - Date.now());
  try {
    const res = await waitForChildExit(child, remaining, {
      kind,
      label,
      destroyStreamsOnExit: true,
      closeGraceMs: options.closeGraceMs,
    });
    return { ...res, killed: true, usedFallbackKill };
  } catch (err) {
    rethrowWithFullBudget(err, timeoutMs, label);
  }
}

/**
 * 安全强杀并有界等待独立 PID 收敛至 ESRCH：
 * - Windows 优先 taskkill /PID <pid> /T /F（windowsHide: true + 有界 timeout），失败/非零/超时自动降级 process.kill(pid, 'SIGKILL')；
 * - POSIX 直接 process.kill(pid, 'SIGKILL')；
 * - 超时必抛 TestTimeoutError（默认 kind='cleanup'）。
 */
export async function killPidAndWait(
  pid: number | undefined | null,
  options: KillPidOptions = {},
): Promise<KillPidResult> {
  const timeoutMs = validateBudgetMs(options.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS, 'killPidAndWait');
  if (!pid || !Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
    return { killed: false, usedFallbackKill: false };
  }
  const kind = options.kind ?? 'cleanup';
  const label = options.label ?? `强杀并等待 PID ${pid} 退出`;
  const platform = options.platform ?? process.platform;
  const taskkillRunner = options.taskkillRunner ?? defaultRunTaskkill;
  const deadline = Date.now() + timeoutMs;
  let usedFallbackKill = false;

  if (platform === 'win32') {
    const remainingBeforeKill = Math.max(1, deadline - Date.now());
    const tkBudget = Math.max(
      1,
      Math.min(
        options.taskkillTimeoutMs ?? Math.max(1, Math.floor(timeoutMs / 2)),
        remainingBeforeKill,
      ),
    );
    const tkResult = await runTaskkillBounded(taskkillRunner, pid, tkBudget);
    if (!tkResult.ok && isPidAlive(pid)) {
      usedFallbackKill = true;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 进程可能已在并发窗口退出
      }
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 进程可能已在并发窗口退出
    }
  }

  const remaining = Math.max(0, deadline - Date.now());
  try {
    await waitForPidExit(pid, remaining, {
      intervalMs: options.intervalMs ?? 25,
      kind,
      label,
    });
    return { killed: true, usedFallbackKill };
  } catch (err) {
    rethrowWithFullBudget(err, timeoutMs, label);
  }
}

function readPidFromJsonFile(filePath: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { readonly pid?: unknown };
    if (typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0) {
      return raw.pid;
    }
    return null;
  } catch {
    return null;
  }
}

function collectCandidatePids(
  pluginDataDir: string,
  knownPid: number | null | undefined,
): number[] {
  const pids = new Set<number>();
  if (typeof knownPid === 'number' && Number.isInteger(knownPid) && knownPid > 0) {
    pids.add(knownPid);
  }
  const runtimePid = readPidFromJsonFile(path.join(pluginDataDir, 'sidecar-runtime.json'));
  if (runtimePid !== null) pids.add(runtimePid);
  const lockPid = readPidFromJsonFile(path.join(pluginDataDir, 'sidecar.lock'));
  if (lockPid !== null) pids.add(lockPid);
  return [...pids];
}

async function probeKernelMutexHeld(pluginDataDir: string): Promise<boolean> {
  try {
    const res = await tryAcquireSidecarKernelMutex(pluginDataDir);
    if (!res.acquired) return true;
    await res.handle.release();
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // macOS Unix socket 文件位于 pluginDataDir 内；目录尚不存在时不可能存在持锁方
    if (code === 'ENOENT' && !fs.existsSync(pluginDataDir)) {
      return false;
    }
    throw err;
  }
}

/**
 * 停稳可能由 MCP 懒启的 detached Sidecar（诚实区分未启动与已触发懒启）：
 * - 已有 PID（knownPid / sidecar-runtime.json / sidecar.lock）或内核锁被持：强杀等待 ESRCH 与内核锁释放后返回 stopped；
 * - lazyStartAttempted === false 且无 PID、内核锁空闲：零空等返回 not_started；
 * - lazyStartAttempted === true（默认）且暂未见 PID/锁：进入有界预持锁探测窗（默认 1500ms / 25ms），
 *   窗内捕获即强杀停稳返回 stopped；窗期满仍无 PID 且锁空闲则默认 Fail-Closed 抛 TestTimeoutError(kind='cleanup')。
 */
export async function stopDetachedSidecarByDataDir(
  pluginDataDir: string,
  options: StopDetachedSidecarOptions = {},
): Promise<StopDetachedSidecarResult> {
  const timeoutMs = validateBudgetMs(
    options.timeoutMs ?? DEFAULT_SIDECAR_STOP_TIMEOUT_MS,
    'stopDetachedSidecarByDataDir',
  );
  const preLockProbeMs = validateBudgetMs(
    options.preLockProbeMs ?? DEFAULT_PRE_LOCK_PROBE_MS,
    'stopDetachedSidecarByDataDir.preLockProbeMs',
  );
  const intervalMs = Math.max(1, options.intervalMs ?? 25);
  const lazyStartAttempted = options.lazyStartAttempted ?? true;

  const knownPidValid =
    typeof options.knownPid === 'number' &&
    Number.isInteger(options.knownPid) &&
    options.knownPid > 0
      ? options.knownPid
      : null;

  let candidatePids = collectCandidatePids(pluginDataDir, knownPidValid);
  let hasAliveCandidate = candidatePids.some((pid) => isPidAlive(pid));
  let mutexHeld = await probeKernelMutexHeld(pluginDataDir);

  if (!hasAliveCandidate && !mutexHeld) {
    // 调用方已拿到本次启动的真实 knownPid，且现已确认退出（ESRCH）并释放内核锁：直接返回 stopped
    if (knownPidValid !== null) {
      return { status: 'stopped', pid: knownPidValid };
    }
    if (!lazyStartAttempted) {
      if (candidatePids.length > 0) {
        return { status: 'stopped', pid: candidatePids[0]! };
      }
      return { status: 'not_started', pid: null };
    }
    // 即使磁盘残留旧死亡 PID（如实例 A 崩溃后重启且调用方未拿到新实例 knownPid），仍须进入预持锁探测窗
    const probeDeadline = Date.now() + preLockProbeMs;
    while (!hasAliveCandidate && !mutexHeld) {
      const remaining = probeDeadline - Date.now();
      if (remaining <= 0) {
        throw new TestTimeoutError(
          'cleanup',
          preLockProbeMs,
          `已触发懒启但预持锁探测窗期满仍未见存活 Sidecar PID 或内核锁（Fail-Closed 阻止放行删目录）：${pluginDataDir}`,
        );
      }
      await sleep(Math.min(intervalMs, remaining));
      // 严格守住预持锁探测窗截止时间：唤醒若已到达或越过 probeDeadline，不再接受窗外晚到持锁为成功捕获
      if (Date.now() >= probeDeadline) {
        throw new TestTimeoutError(
          'cleanup',
          preLockProbeMs,
          `已触发懒启但预持锁探测窗期满仍未见存活 Sidecar PID 或内核锁（Fail-Closed 阻止放行删目录）：${pluginDataDir}`,
        );
      }
      candidatePids = collectCandidatePids(pluginDataDir, knownPidValid);
      hasAliveCandidate = candidatePids.some((pid) => isPidAlive(pid));
      mutexHeld = await probeKernelMutexHeld(pluginDataDir);
    }
  }

  const deadline = Date.now() + timeoutMs;
  let primaryPid: number | null = null;

  for (;;) {
    candidatePids = collectCandidatePids(pluginDataDir, options.knownPid);
    for (const pid of candidatePids) {
      if (isPidAlive(pid)) {
        if (primaryPid === null) primaryPid = pid;
        const remaining = Math.max(0, deadline - Date.now());
        try {
          await killPidAndWait(pid, {
            timeoutMs: remaining,
            intervalMs,
            kind: 'cleanup',
            label: `强杀 detached Sidecar PID=${pid}`,
            platform: options.platform,
            taskkillRunner: options.taskkillRunner,
          });
        } catch (err) {
          rethrowWithFullBudget(err, timeoutMs, `等待 detached Sidecar 停稳：${pluginDataDir}`);
        }
      }
    }

    const anyAlive = candidatePids.some((pid) => isPidAlive(pid));
    mutexHeld = await probeKernelMutexHeld(pluginDataDir);
    if (!anyAlive && !mutexHeld) {
      return { status: 'stopped', pid: primaryPid };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new TestTimeoutError(
        'cleanup',
        timeoutMs,
        `等待 detached Sidecar 停稳与内核锁释放超时：${pluginDataDir}`,
      );
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

/**
 * 严格两阶段清理编排：
 * - Phase 1：并发执行全部独立进程/句柄停稳任务（Promise.allSettled，单项失败绝不阻断其余进程清理）；
 * - Phase 2：仅当 Phase 1 全部成功（0 失败）时才执行 removeDirs 的 Promise.allSettled(rmTempDirSafe)；
 *   若 Phase 1 存在任意失败，跳过 Phase 2 删目录并抛出 AggregateError。
 */
export async function runTeardown(options: TeardownOptions): Promise<void> {
  const stopTasks = options.stopProcesses ?? [];
  const stopResults = await Promise.allSettled(
    stopTasks.map((fn) => Promise.resolve().then(() => fn())),
  );
  const stopErrors = stopResults
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => r.reason);
  if (stopErrors.length > 0) {
    throw new AggregateError(
      stopErrors,
      `[teardown] Phase 1 进程/句柄清理存在 ${stopErrors.length} 项失败，已跳过 Phase 2 目录删除。`,
    );
  }

  const dirs = options.removeDirs ?? [];
  if (dirs.length === 0) return;
  const rmResults = await Promise.allSettled(
    dirs.map((dir) => rmTempDirSafe(dir, options.rmOptions)),
  );
  const rmErrors = rmResults
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => r.reason);
  if (rmErrors.length > 0) {
    throw new AggregateError(
      rmErrors,
      `[teardown] Phase 2 临时目录删除存在 ${rmErrors.length} 项失败。`,
    );
  }
}

function appendTail(current: string, addition: string, maxChars: number): string {
  if (addition.length === 0) return current;
  const combined = current + addition;
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars);
}

function resolveCallToolTimeoutMs(
  name: string,
  args: Readonly<Record<string, unknown>>,
  explicitTimeoutMs: number | undefined,
  defaultTimeoutMs: number,
  headroomMs: number,
): number {
  const rawTimeoutSec = args['timeoutSec'];
  if (typeof rawTimeoutSec === 'number' && Number.isFinite(rawTimeoutSec) && rawTimeoutSec >= 0) {
    const innerMs = rawTimeoutSec * 1_000;
    const minOuterMs = innerMs + headroomMs;
    if (explicitTimeoutMs !== undefined) {
      if (!Number.isFinite(explicitTimeoutMs) || explicitTimeoutMs <= innerMs) {
        throw new RangeError(
          `工具 ${name} 的外层 RPC 超时（${String(explicitTimeoutMs)}ms）必须大于内层 timeoutSec * 1000（${innerMs}ms），避免外层/内层超时撞车。`,
        );
      }
      if (explicitTimeoutMs < minOuterMs) {
        throw new RangeError(
          `工具 ${name} 的外层 RPC 超时（${String(explicitTimeoutMs)}ms）未满足最低余量要求（>= timeoutSec * 1000 + headroomMs = ${minOuterMs}ms）。`,
        );
      }
      return explicitTimeoutMs;
    }
    return Math.max(defaultTimeoutMs, minOuterMs);
  }
  return explicitTimeoutMs ?? defaultTimeoutMs;
}

interface PendingWaiter {
  readonly resolve: (msg: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * 统一的 stdio JSON-RPC 行客户端：
 * - 基于 createUtf8LineSplitter（StringDecoder('utf8')）防跨块中文/Emoji 损坏并在 end 刷新尾帧；
 * - 仅在 stdout end 且子进程 close 后才拒绝未决 waiter（绝不在 exit 抢跑丢回包），并附带 stderr 摘要；
 * - waitResponse 超时必抛 TestTimeoutError(kind='rpc')；
 * - 对含 timeoutSec 的工具调用校验外层 RPC 超时余量（<= timeoutSec * 1000 立即 Fail-Fast）；
 * - 追踪 hasSentToolCall() 供清理阶段精确判定是否可能已触发 Sidecar 懒启。
 */
export function createStdioJsonRpcClient(
  child: ChildProcessWithoutNullStreams,
  options: StdioJsonRpcClientOptions = {},
): StdioJsonRpcClient {
  const defaultTimeoutMs = validateBudgetMs(
    options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    'createStdioJsonRpcClient.defaultTimeoutMs',
  );
  const headroomMs = options.headroomMs ?? DEFAULT_RPC_HEADROOM_MS;
  if (!Number.isFinite(headroomMs) || headroomMs <= 0) {
    throw new RangeError(
      `createStdioJsonRpcClient.headroomMs 必须为正有限数（> 0），实得：${String(headroomMs)}`,
    );
  }
  const closeGraceMs = validateBudgetMs(
    options.closeGraceMs ?? DEFAULT_RPC_CLOSE_GRACE_MS,
    'createStdioJsonRpcClient.closeGraceMs',
  );
  const closeKillTimeoutMs = validateBudgetMs(
    options.closeKillTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS,
    'createStdioJsonRpcClient.closeKillTimeoutMs',
  );
  const maxStderrChars = options.maxStderrChars ?? DEFAULT_MAX_STDERR_CHARS;

  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, PendingWaiter>();
  let rootsResponder: () => readonly { readonly uri: string; readonly name?: string }[] =
    options.rootsResponder ?? (() => []);
  let sentToolCall = false;
  let stdoutEnded = child.stdout.readableEnded;
  let processClosed =
    isChildExited(child) &&
    child.stdout.readableEnded &&
    (child.stderr.closed || child.stderr.destroyed);
  let closeCode: number | null = child.exitCode;
  let closeSignal: NodeJS.Signals | null = child.signalCode;
  let closeErrorCause: { readonly message: string; readonly cause: unknown } | null = null;
  let closedError: Error | null = null;
  let stderrTail = '';
  const stderrDecoder = new StringDecoder('utf8');

  const rejectAllWaiters = (err: Error): void => {
    for (const [id, waiter] of [...waiters.entries()]) {
      waiters.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  };

  const maybeRejectPendingWaiters = (): void => {
    if (!stdoutEnded || !processClosed || closedError !== null) return;
    stderrTail = appendTail(stderrTail, stderrDecoder.end(), maxStderrChars);
    const trimmedStderr = stderrTail.trim();
    const stderrSuffix =
      trimmedStderr.length > 0 ? `；stderr 摘要：${trimmedStderr}` : '';
    const parseSuffix =
      closeErrorCause !== null ? `；${closeErrorCause.message}` : '';
    closedError = new Error(
      `stdio JSON-RPC 子进程已关闭（exitCode=${String(closeCode ?? child.exitCode)}, signal=${String(closeSignal ?? child.signalCode)}）${parseSuffix}${stderrSuffix}`,
      closeErrorCause !== null ? { cause: closeErrorCause.cause } : undefined,
    );
    rejectAllWaiters(closedError);
  };

  const splitter = createUtf8LineSplitter((rawLine) => {
    const line = rawLine.trim();
    if (line.length === 0) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch (cause) {
      // 缓冲非法/截断尾帧至 stdout end 与 close 双事件收敛后再连同 stderr 摘要统一拒绝
      if (closeErrorCause === null) {
        closeErrorCause = {
          message: `stdio JSON-RPC stdout 行解析失败：${line.slice(0, 200)}`,
          cause,
        };
      }
      return;
    }

    if (typeof parsed['method'] === 'string' && parsed['id'] !== undefined) {
      if (
        parsed['method'] === 'roots/list' &&
        !child.stdin.destroyed &&
        !child.stdin.writableEnded
      ) {
        try {
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: parsed['id'],
              result: { roots: rootsResponder() },
            })}\n`,
          );
        } catch {
          // 忽略已断开的 stdin
        }
      }
      return;
    }

    if (typeof parsed['id'] === 'number') {
      const id = parsed['id'];
      const waiter = waiters.get(id);
      if (waiter) {
        waiters.delete(id);
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else {
        responses.set(id, parsed);
      }
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = appendTail(stderrTail, stderrDecoder.write(chunk), maxStderrChars);
  });
  child.stderr.once('end', () => {
    stderrTail = appendTail(stderrTail, stderrDecoder.end(), maxStderrChars);
  });

  child.stdout.on('data', (chunk: Buffer) => {
    splitter.push(chunk);
  });
  // 仅在 stdout 正常 end 时刷新尾帧并置 stdoutEnded；强毁流触发的 close 不得伪造 end 或提前拒绝 waiter
  child.stdout.once('end', () => {
    splitter.end();
    stdoutEnded = true;
    maybeRejectPendingWaiters();
  });

  // 严禁在 exit 抢跑拒绝未决 waiter；等待 stdout end 与 close 均完成后才收尾
  child.once('close', (code, signal) => {
    closeCode = code;
    closeSignal = signal;
    processClosed = true;
    maybeRejectPendingWaiters();
  });

  const waitResponse = (
    id: number,
    timeoutMs: number = defaultTimeoutMs,
  ): Promise<Record<string, unknown>> => {
    const budgetMs = validateBudgetMs(timeoutMs, 'waitResponse');
    const existing = responses.get(id);
    if (existing) {
      responses.delete(id);
      return Promise.resolve(existing);
    }
    if (closedError !== null) {
      return Promise.reject(closedError);
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new TestTimeoutError('rpc', budgetMs, `等待 JSON-RPC 响应 id=${id}`));
      }, budgetMs);
      waiters.set(id, { resolve, reject, timer });
    });
  };

  return {
    send(payload) {
      if (payload['method'] === 'tools/call') {
        sentToolCall = true;
      }
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitResponse,
    async callToolRaw(id, name, args, timeoutMs) {
      const effectiveTimeoutMs = resolveCallToolTimeoutMs(
        name,
        args,
        timeoutMs,
        defaultTimeoutMs,
        headroomMs,
      );
      sentToolCall = true;
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        })}\n`,
      );
      return await waitResponse(id, effectiveTimeoutMs);
    },
    async callTool(id, name, args, timeoutMs) {
      const resp = (await this.callToolRaw(id, name, args, timeoutMs)) as {
        readonly result?: RpcToolResult;
      };
      assert.ok(resp.result, `工具 ${name} 期望返回 result，实际：${JSON.stringify(resp)}`);
      return resp.result;
    },
    setRootsResponder(fn) {
      rootsResponder = fn;
    },
    hasSentToolCall() {
      return sentToolCall;
    },
    async close() {
      try {
        if (isChildExited(child)) {
          await waitForChildExit(child, closeKillTimeoutMs, {
            kind: 'cleanup',
            label: '等待已退出 stdio RPC 子进程管道收尾',
            destroyStreamsOnExit: true,
          });
          return;
        }
        try {
          if (!child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.end();
          }
        } catch {
          // 忽略 stdin 已关闭错误
        }
        try {
          await waitForChildExit(child, closeGraceMs, {
            kind: 'cleanup',
            label: '优雅等待 stdio RPC 子进程退出',
          });
        } catch {
          await killAndWaitChild(child, {
            timeoutMs: closeKillTimeoutMs,
            kind: 'cleanup',
            label: '强杀超时未退出的 stdio RPC 子进程',
          });
        }
      } finally {
        if (closedError === null) {
          stderrTail = appendTail(stderrTail, stderrDecoder.end(), maxStderrChars);
          const trimmedStderr = stderrTail.trim();
          const stderrSuffix =
            trimmedStderr.length > 0 ? `；stderr 摘要：${trimmedStderr}` : '';
          closedError = new Error(`stdio JSON-RPC 客户端已关闭${stderrSuffix}`);
          rejectAllWaiters(closedError);
        }
      }
    },
  };
}
