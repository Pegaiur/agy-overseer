// packages/drivers/src/worktree-git-exec.ts — Git 子进程托管执行（超时与超限输出统一经进程树两阶段停稳并产出诚实 stopEvidence）

import crypto from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ContractError, ERROR_CODES, type StopEvidence } from '@ovsr/protocol';
import {
  createProcessTreeController,
  spawnManagedProcess,
  type GitExecResult,
  type PosixGroupKiller,
  type ProcessLike,
  type TaskkillExecutor,
} from '@ovsr/platform';
import { ensureAnchoredRunArchiveDir } from './run-archive-path.ts';

/** 校验 runId 为单段安全目录名并创建/锚定于 runsDir 下（写路径专用）。 */
export function resolveAnchoredRunArchiveDir(
  runsDir: string,
  runId: string,
  platform: NodeJS.Platform,
): string {
  const res = ensureAnchoredRunArchiveDir(runsDir, runId, platform);
  if (!res.ok) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `freezeDelivery ${res.message}`,
    );
  }
  return res.runDir;
}

/**
 * 有界读取文件前 maxBytes+1 字节，避免在判断超限前全量读入大文件。
 */
export function readBoundedFileBytesSync(
  filePath: string,
  maxBytes: number,
): { readonly bytes: Buffer; readonly truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const probeBytes = limit + 1;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.max(1, probeBytes));
    let totalRead = 0;
    while (totalRead < buf.length) {
      const remaining = buf.length - totalRead;
      const n = fs.readSync(fd, buf, totalRead, remaining, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const truncated = totalRead > limit;
    return {
      bytes: buf.subarray(0, Math.min(totalRead, limit)),
      truncated,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function writeAtomicArchiveFile(filePath: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

export const DEFAULT_GIT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_GIT_MAX_STDERR_BYTES = 4 * 1024 * 1024;
export const DEFAULT_GIT_STOP_BUDGET_MS = 4_000;

export interface ManagedGitExecOptions {
  readonly gitExe: string;
  readonly timeoutMs: number;
  readonly stopBudgetMs?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly platform?: NodeJS.Platform;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly execTaskkill?: TaskkillExecutor;
  readonly killGroup?: PosixGroupKiller;
  readonly spawnFn?: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly windowsHide: boolean;
      readonly platform?: NodeJS.Platform;
    },
  ) => ChildProcess;
}

function buildSafeGitEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string') out[k] = v;
  }
  out['GIT_OPTIONAL_LOCKS'] = '0';
  out['GIT_TERMINAL_PROMPT'] = '0';
  return out;
}

/** Git 子进程经进程树强杀后，只要确认 exitSeen && closeSeen 且无强杀失败/超时/仍存活/管道未闭风险即确认停稳。 */
function isGitStopConfirmed(evidence: StopEvidence): boolean {
  if (evidence.exitSeen !== true || evidence.closeSeen !== true) return false;
  if (
    evidence.residualRisk === 'kill_timeout' ||
    evidence.residualRisk === 'kill_failed' ||
    evidence.residualRisk === 'process_still_alive' ||
    evidence.residualRisk === 'pipe_open_after_exit'
  ) {
    return false;
  }
  return true;
}

/**
 * 托管执行 git 子进程：
 * - 超时或 stdout/stderr 超限时统一走 createProcessTreeController 进程树强停；
 * - 等停稳证据归档后返回诚实的 timedOut / errorCode / stopEvidence / stopConfirmed。
 */
export function execGitManaged(
  cwd: string,
  args: readonly string[],
  options: ManagedGitExecOptions,
): Promise<GitExecResult> {
  const platform = options.platform ?? process.platform;
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_GIT_MAX_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_GIT_MAX_STDERR_BYTES;
  const stopBudgetMs = Math.max(50, Math.floor(options.stopBudgetMs ?? DEFAULT_GIT_STOP_BUDGET_MS));
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
  const env = buildSafeGitEnv(options.baseEnv);
  const spawnImpl = options.spawnFn ?? spawnManagedProcess;

  return new Promise<GitExecResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(options.gitExe, ['-C', cwd, ...args], {
        cwd,
        env,
        windowsHide: true,
        platform,
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      resolve({
        ok: false,
        stdout: '',
        stderr: e?.message ?? String(err),
        exitCode: null,
        errorCode: typeof e?.code === 'string' ? e.code : 'SPAWN_ERROR',
      });
      return;
    }

    child.stdin?.end();

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let finished = false;
    let abortReason: 'timeout' | 'output_limit' | null = null;
    let stopPromise: Promise<void> | null = null;
    let spawnErr: NodeJS.ErrnoException | null = null;

    const processTree = createProcessTreeController({
      child: child as unknown as ProcessLike,
      budgetMs: stopBudgetMs,
      skipGracefulWait: true,
      platform,
      ...(options.execTaskkill ? { execTaskkill: options.execTaskkill } : {}),
      ...(options.killGroup ? { killGroup: options.killGroup } : {}),
    });

    const finalize = (result: GitExecResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };

    const requestStop = (reason: 'timeout' | 'output_limit') => {
      if (finished) return;
      if (abortReason === null) abortReason = reason;
      clearTimeout(timer);
      if (stopPromise !== null) return;
      stopPromise = processTree
        .stop(reason, { budgetMs: stopBudgetMs, skipGracefulWait: true })
        .then((res) => {
          const evidence = res.evidence;
          const stopConfirmed = isGitStopConfirmed(evidence);
          const stdout = Buffer.concat(stdoutChunks).toString('utf8');
          const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
          const stopSuffix = stopConfirmed
            ? '已终止子进程'
            : `未确认子进程停稳（residualRisk=${evidence.residualRisk}，exitSeen=${String(evidence.exitSeen)}）`;
          const summary =
            reason === 'timeout'
              ? `git ${args[0] ?? ''} 超时（${timeoutMs}ms），${stopSuffix}`
              : `git ${args[0] ?? ''} 输出超过上限，${stopSuffix}`;
          finalize({
            ok: false,
            stdout,
            stderr: rawStderr ? `${rawStderr}\n${summary}` : summary,
            exitCode: child.exitCode,
            errorCode: reason === 'timeout' ? 'ETIMEDOUT' : 'EMSGSIZE',
            timedOut: reason === 'timeout',
            stopEvidence: evidence,
            stopConfirmed,
          });
        })
        .catch(() => {
          finalize({
            ok: false,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8') || reason,
            exitCode: child.exitCode,
            errorCode: reason === 'timeout' ? 'ETIMEDOUT' : 'EMSGSIZE',
            timedOut: reason === 'timeout',
            stopConfirmed: false,
          });
        });
    };

    const timer = setTimeout(() => {
      requestStop('timeout');
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (finished || abortReason !== null) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        requestStop('output_limit');
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (finished || abortReason !== null) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxStderrBytes) {
        requestStop('output_limit');
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnErr = err;
      if (stopPromise !== null) return;
      if (!child.pid) {
        finalize({
          ok: false,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: err.message,
          exitCode: null,
          errorCode: typeof err.code === 'string' ? err.code : 'SPAWN_ERROR',
        });
      }
    });

    child.once('close', (code) => {
      if (stopPromise !== null) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (spawnErr) {
        finalize({
          ok: false,
          stdout,
          stderr: stderr || spawnErr.message,
          exitCode: code,
          errorCode: typeof spawnErr.code === 'string' ? spawnErr.code : 'SPAWN_ERROR',
        });
        return;
      }
      finalize({
        ok: code === 0,
        stdout,
        stderr,
        exitCode: code,
      });
    });
  });
}
