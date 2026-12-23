// Git Worktree 与隔离 --gemini-dir 管理器：保护主检出，提供变更盘点与统一 runs/<runId>/ 产物固化。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContractError, ERROR_CODES, normalizeRelPath } from '../shared/contract.mjs';
import {
  isNetworkPath,
  isWithinRootWin,
  normalizeWinPath,
} from '../shared/paths.mjs';
import {
  isLocalAbsoluteWinPath,
  isSinglePathSegment,
  sameFileIdentity,
  validateWorktreeLifecycle,
} from '../shared/worktree-retention.mjs';
import {
  computeCwdRel,
  computeRepoKey,
  foldPathForCompare,
  toCheckoutRelPath,
} from '../shared/workspace.mjs';
import {
  MAX_FROZEN_ADDED_FILE_BYTES,
  redactSensitiveText,
  truncateHeadTail,
} from '../shared/primitives.mjs';
import { resolveSpawnSpec } from '../platform/discovery.mjs';
import { spawnManagedProcess } from '../platform/process-tree.mjs';
import { resolveGitExecutable, resolveRealExistingDir } from '../platform/workspace.mjs';
import {
  readBoundedFileSync,
  readBoundedTextFileStrict,
  realpathSafe,
  resolveRealLocalDir,
  trimIncompleteUtf8Tail,
} from '../platform/fs-security.mjs';
import {
  appendUniqueScopeGap,
  filterUnifiedDiffByScope,
  isDirtyMatchScope,
  isPathInScope,
  normalizeGitStatusRelPath,
  normalizeMatchCase,
  parseNameStatusZ,
  parseNulPathsZ,
  parsePorcelainStatusZStrict,
} from './worktree-diff-parse.mjs';

function statIdentity(st) {
  if (!st || st.dev === undefined || st.ino === undefined) return null;
  return { dev: String(st.dev), ino: String(st.ino) };
}

function resolveDirWithIdentity(rawPath) {
  const res = resolveRealLocalDir(rawPath);
  if (!res.ok) return res;
  try {
    const st = fs.statSync(res.path, { bigint: true });
    if (!st.isDirectory()) return { ok: false, reason: 'not_dir', normalized: res.normalized };
    return { ok: true, path: res.path, identity: statIdentity(st) };
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'missing' : 'unreadable', normalized: res.normalized };
  }
}

function checkDirectChildDir(baseDir, childName) {
  if (!isSinglePathSegment(childName)) {
    return { status: 'invalid', reason: 'invalid_name' };
  }
  const childPath = path.join(baseDir, childName);
  let st;
  try {
    st = fs.statSync(childPath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { status: 'missing', reason: 'missing' };
    }
    return { status: 'invalid', reason: err?.code || 'unreadable' };
  }
  if (!st.isDirectory()) {
    return { status: 'invalid', reason: 'not_directory' };
  }
  const realRes = resolveRealLocalDir(childPath);
  if (!realRes.ok) {
    return { status: 'invalid', reason: realRes.reason };
  }
  return { status: 'exists', path: realRes.path, identity: statIdentity(st) };
}

const DEFAULT_BASE_TEMP_DIR = path.join(os.tmpdir(), 'agy-overseer-worktrees');
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_GIT_MAX_STDERR_BYTES = 1024 * 1024;
const DEFAULT_DIFF_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_MAX_BYTES = 256 * 1024;
const MAX_META_POINTER_BYTES = 8 * 1024;
const MAX_EVIDENCE_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(png|jpe?g)$/i;
const STRICT_GIT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export const resolveGitExe = resolveGitExecutable;

function buildSafeGitEnv(baseEnv = process.env) {
  const upper = new Map();
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (typeof v === 'string') upper.set(k.toUpperCase(), v);
  }
  const safe = { NoDefaultCurrentDirectoryInExePath: '1' };
  for (const key of [
    'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATH', 'PATHEXT',
    'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOMEDRIVE', 'HOMEPATH',
  ]) {
    const val = upper.get(key);
    if (val !== undefined) safe[key] = val;
  }
  return safe;
}

const DEFAULT_GIT_STOP_BUDGET_MS = 4_000;
const DEFAULT_GIT_GRACEFUL_STOP_MS = 200;

function isGitStopConfirmed(evidence) {
  if (!evidence) return true;
  if (evidence.exitSeen !== true || evidence.closeSeen !== true) return false;
  if (
    evidence.killExit === 'ETIMEDOUT' ||
    evidence.residualRisk === 'kill_timeout' ||
    evidence.residualRisk === 'kill_failed' ||
    evidence.residualRisk === 'process_still_alive' ||
    evidence.residualRisk === 'pipe_open_after_exit'
  ) {
    return false;
  }
  return true;
}

export function spawnGitCore(
  args,
  cwd,
  gitExe,
  {
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    maxStdoutBytes = DEFAULT_GIT_MAX_STDOUT_BYTES,
    maxStderrBytes = DEFAULT_GIT_MAX_STDERR_BYTES,
    signal = null,
    strictUtf8 = false,
    waitForCloseOnAbort = true,
    truncateOnLimit = false,
    stopBudgetMs = DEFAULT_GIT_STOP_BUDGET_MS,
    spawnFn = null,
    execFileFn = null,
    killFn = null,
    platform = null,
  } = {},
) {
  const fail = (reason, exitCode = -1, errorMessage = reason, extra = null) => ({
    ok: false,
    reason,
    exitCode,
    stdout: '',
    stderr: '',
    truncated: false,
    errorMessage,
    ...(extra || {}),
  });
  if (signal?.aborted) {
    return Promise.resolve(fail('aborted'));
  }
  return new Promise((resolve) => {
    let managed;
    try {
      const safeEnv = buildSafeGitEnv(process.env);
      const spawnSpec = resolveSpawnSpec(gitExe, args, { env: safeEnv });
      managed = spawnManagedProcess({
        exe: spawnSpec.exe,
        args: spawnSpec.args,
        cwd,
        env: safeEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        ...(spawnFn ? { spawnFn } : {}),
        ...(execFileFn ? { execFileFn } : {}),
        ...(killFn ? { killFn } : {}),
        ...(platform ? { platform } : {}),
      });
    } catch (err) {
      resolve(fail(err?.code === 'ENOENT' ? 'git_unavailable' : 'spawn_error', -1, err?.message || String(err)));
      return;
    }

    const child = managed.child;
    if (!child) {
      const err = managed.getSpawnError();
      resolve(fail(err?.code === 'ENOENT' ? 'git_unavailable' : 'spawn_error', -1, err?.message || String(err || 'spawn_error')));
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let abortReason = null;
    let errorMessage = '';
    let finished = false;
    let stopPromise = null;
    let closeCode = null;

    const finalize = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(result);
    };

    const finalizeAfterStop = (evidence) => {
      const exitInfo = managed.getExitInfo();
      const code = closeCode ?? exitInfo.exitCode ?? -1;
      const stopConfirmed = isGitStopConfirmed(evidence);
      const stopFields = { stopEvidence: evidence, stopConfirmed };
      if (abortReason === 'output_truncated' && stdoutTruncated && !stderrTruncated) {
        if (!stopConfirmed) {
          finalize(
            fail(
              'output_truncated',
              code,
              `输出超出上限且未确认子进程停稳（residualRisk=${evidence?.residualRisk ?? 'unknown'}，exitSeen=${String(evidence?.exitSeen ?? false)}）`,
              stopFields,
            ),
          );
          return;
        }
        const stdoutBuf = Buffer.concat(stdoutChunks);
        const validLen = trimIncompleteUtf8Tail(stdoutBuf, stdoutBuf.length, Infinity);
        const stderrBuf = Buffer.concat(stderrChunks);
        finalize({
          ok: true,
          reason: 'output_truncated',
          exitCode: code,
          stdout: stdoutBuf.subarray(0, validLen).toString('utf8'),
          stderr: stderrBuf.toString('utf8'),
          truncated: true,
          errorMessage: '',
          ...stopFields,
        });
        return;
      }
      finalize(fail(abortReason, code, errorMessage || abortReason, stopFields));
    };

    const requestStop = (reason) => {
      if (finished) return;
      if (abortReason === null) abortReason = reason;
      clearTimeout(timer);
      if (stopPromise === null) {
        const safeBudget = Math.max(10, Math.floor(stopBudgetMs));
        const gracefulBudgetMs = Math.min(DEFAULT_GIT_GRACEFUL_STOP_MS, Math.max(1, Math.floor(safeBudget * 0.15)));
        const remainAfterGraceful = Math.max(2, safeBudget - gracefulBudgetMs);
        const forceKillBudgetMs = Math.max(1, Math.floor(remainAfterGraceful * 0.7));
        const cleanupBudgetMs = Math.max(1, remainAfterGraceful - forceKillBudgetMs);
        stopPromise = managed.stop({
          cause: reason,
          skipGracefulWait: false,
          totalBudgetMs: safeBudget,
          gracefulBudgetMs,
          forceKillBudgetMs,
          cleanupBudgetMs,
          closeGraceful: () => {
            try { child.kill(); } catch {}
          },
        });
        if (!waitForCloseOnAbort) {
          stopPromise.catch(() => {});
          finalize(fail(abortReason, -1, errorMessage || abortReason, { stopEvidence: null, stopConfirmed: false }));
          return;
        }
        stopPromise.then(
          (evidence) => finalizeAfterStop(evidence),
          () => finalizeAfterStop(managed.getStopEvidence()),
        );
      }
    };

    const onAbort = () => requestStop('aborted');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => requestStop('timeout'), timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (abortReason !== null) return;
      if (stdoutBytes + chunk.length > maxStdoutBytes) {
        if (truncateOnLimit) {
          const remain = Math.max(0, maxStdoutBytes - stdoutBytes);
          if (remain > 0) {
            stdoutChunks.push(chunk.subarray(0, remain));
            stdoutBytes += remain;
          }
          stdoutTruncated = true;
          requestStop('output_truncated');
          return;
        }
        stdoutChunks.length = 0;
        requestStop('output_truncated');
        return;
      }
      stdoutBytes += chunk.length;
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      if (abortReason !== null) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxStderrBytes) {
        stderrChunks.length = 0;
        stderrTruncated = true;
        requestStop('output_truncated');
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once('error', (err) => {
      if (abortReason !== null) return;
      abortReason = err?.code === 'ENOENT' ? 'git_unavailable' : 'spawn_error';
      errorMessage = err?.message || String(err);
      // 等待已创建子进程触发 close 以回收资源，避免残留进程或竞态。
      if (!waitForCloseOnAbort || !managed.hasSpawned()) {
        finalize(fail(abortReason, -1, errorMessage));
      }
    });

    child.once('close', (exitCode) => {
      const code = exitCode ?? -1;
      closeCode = code;
      // 已触发强停流程时，一律等 managed.stop() 完成强杀确认与停稳证据归档后再结算
      if (stopPromise !== null) {
        return;
      }
      if (abortReason !== null) {
        finalize(fail(abortReason, code, errorMessage || abortReason));
        return;
      }
      if (signal?.aborted) {
        finalize(fail('aborted', code));
        return;
      }
      const stdoutBuf = Buffer.concat(stdoutChunks);
      const stderrBuf = Buffer.concat(stderrChunks);
      if (strictUtf8) {
        try {
          const stdout = STRICT_GIT_UTF8_DECODER.decode(stdoutBuf);
          const stderr = STRICT_GIT_UTF8_DECODER.decode(stderrBuf);
          finalize({ ok: true, reason: null, exitCode: code, stdout, stderr, truncated: false, errorMessage: '' });
        } catch {
          finalize(fail('invalid_utf8', code));
        }
        return;
      }
      // 非探针调用（如 git diff 大输出）：保留 Buffer.toString('utf8') 容错解码，避免单处非法字节阻断整份 diff
      finalize({
        ok: true,
        reason: null,
        exitCode: code,
        stdout: stdoutBuf.toString('utf8'),
        stderr: stderrBuf.toString('utf8'),
        truncated: false,
        errorMessage: '',
      });
    });
  });
}

function formatGitStopOutcome(res) {
  if (res.stopConfirmed === false) {
    return `未确认子进程停稳（residualRisk=${res.stopEvidence?.residualRisk ?? 'unknown'}，exitSeen=${String(res.stopEvidence?.exitSeen ?? false)}）`;
  }
  return '已终止子进程';
}

async function defaultExecGit(
  args,
  cwd,
  gitExe,
  {
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    maxStdoutBytes = DEFAULT_GIT_MAX_STDOUT_BYTES,
    maxStderrBytes = DEFAULT_GIT_MAX_STDERR_BYTES,
    truncateOnLimit = false,
    stopBudgetMs = DEFAULT_GIT_STOP_BUDGET_MS,
    spawnFn = null,
    execFileFn = null,
    killFn = null,
    platform = null,
  } = {},
) {
  const res = await spawnGitCore(args, cwd, gitExe, {
    timeoutMs,
    maxStdoutBytes,
    maxStderrBytes,
    strictUtf8: false,
    waitForCloseOnAbort: true,
    truncateOnLimit,
    stopBudgetMs,
    spawnFn,
    execFileFn,
    killFn,
    platform,
  });
  if (!res.ok) {
    if (res.reason === 'timeout') {
      throw new Error(`[worktrees] 执行 git ${args[0] || ''} 超时（${timeoutMs}ms），${formatGitStopOutcome(res)}。`);
    }
    if (res.reason === 'output_truncated') {
      throw new Error(`[worktrees] 执行 git ${args[0] || ''} 输出超出上限，${formatGitStopOutcome(res)}。`);
    }
    throw new Error(`[worktrees] 执行 git ${args[0] || ''} 失败: ${res.errorMessage || res.reason}`);
  }
  return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, truncated: Boolean(res.truncated) };
}

export async function execGitBounded(
  args,
  cwd,
  gitExe,
  {
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    maxStdoutBytes = DEFAULT_PROBE_MAX_BYTES,
    maxStderrBytes = 16 * 1024,
    signal = null,
    stopBudgetMs = DEFAULT_GIT_STOP_BUDGET_MS,
    spawnFn = null,
    execFileFn = null,
    killFn = null,
    platform = null,
  } = {},
) {
  const { ok, reason, exitCode, stdout, stderr, stopEvidence, stopConfirmed } = await spawnGitCore(args, cwd, gitExe, {
    timeoutMs,
    maxStdoutBytes,
    maxStderrBytes,
    signal,
    strictUtf8: true,
    waitForCloseOnAbort: true,
    stopBudgetMs,
    spawnFn,
    execFileFn,
    killFn,
    platform,
  });
  return {
    ok,
    reason,
    exitCode,
    stdout,
    stderr,
    ...(stopEvidence ? { stopEvidence, stopConfirmed } : {}),
  };
}

function callInjectedGitWithTimeout(
  execGitFn,
  args,
  cwd,
  { timeoutMs = DEFAULT_GIT_TIMEOUT_MS, maxStdoutBytes, maxStderrBytes, signal } = {},
) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, reason: 'aborted', value: undefined, error: null });
  }
  const callOpts = { timeoutMs };
  if (maxStdoutBytes !== undefined) callOpts.maxStdoutBytes = maxStdoutBytes;
  if (maxStderrBytes !== undefined) callOpts.maxStderrBytes = maxStderrBytes;
  if (signal !== undefined) callOpts.signal = signal;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(outcome);
    };
    const onAbort = () => finish({ ok: false, reason: 'aborted', value: undefined, error: null });
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      finish({ ok: false, reason: 'timeout', value: undefined, error: null });
    }, timeoutMs);
    Promise.resolve()
      .then(() => execGitFn(args, cwd, callOpts))
      .then(
        (value) => finish({ ok: true, reason: null, value, error: null }),
        (error) => finish({ ok: false, reason: 'error', value: undefined, error }),
      );
  });
}

function parseSinglePointerLine(text, prefix = '') {
  if (typeof text !== 'string') return null;
  const trimmed = text.replace(/\r?\n$/, '');
  if (trimmed.length === 0 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (prefix) {
    if (!trimmed.startsWith(prefix)) return null;
    const value = trimmed.slice(prefix.length);
    if (value.length === 0 || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) return null;
    return value;
  }
  if (trimmed.trim() !== trimmed) return null;
  return trimmed;
}

function resolvePointerTarget(baseDir, rawTarget) {
  if (typeof rawTarget !== 'string' || rawTarget.length === 0 || isNetworkPath(rawTarget)) {
    return null;
  }
  try {
    const resolved = path.win32.isAbsolute(rawTarget)
      ? normalizeWinPath(rawTarget)
      : normalizeWinPath(path.win32.resolve(baseDir, rawTarget));
    if (isNetworkPath(resolved) || !isLocalAbsoluteWinPath(resolved)) return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * 核验工作树目录 `.git` 指针与管理目录 `gitdir`、`commondir` 双向回指及物理身份。
 * 未提供 commonDir 时自动从 `.git` -> adminDir -> `commondir` 推导，避免重复读取元数据指针。
 */
function inspectWorktreeMetadataLinks({ worktreePath, commonDir = null, commonIdentity = null }) {
  if (!isLocalAbsoluteWinPath(worktreePath)) {
    return { ok: false, reason: 'invalid_path' };
  }
  const normWt = normalizeWinPath(worktreePath);
  const dotGitPath = normalizeWinPath(path.win32.join(normWt, '.git'));

  const dotGitRes = readBoundedTextFileStrict({
    targetPath: dotGitPath,
    maxBytes: MAX_META_POINTER_BYTES,
  });
  if (!dotGitRes.ok) {
    return { ok: false, reason: `dotgit_${dotGitRes.reason}` };
  }
  const rawAdminTarget = parseSinglePointerLine(dotGitRes.text, 'gitdir: ');
  if (!rawAdminTarget) {
    return { ok: false, reason: 'dotgit_format_invalid' };
  }
  const adminCandidate = resolvePointerTarget(normWt, rawAdminTarget);
  if (!adminCandidate) {
    return { ok: false, reason: 'admin_path_invalid' };
  }

  let normCommon = null;
  let effectiveCommonIdentity = commonIdentity;
  let realAdminDir = null;
  let adminName = null;
  let adminIdentity = null;
  let commonPtrRes = null;

  if (commonDir !== null && commonDir !== undefined) {
    if (!isLocalAbsoluteWinPath(commonDir)) {
      return { ok: false, reason: 'invalid_path' };
    }
    normCommon = normalizeWinPath(commonDir);
    const expectedWorktreesParent = normalizeWinPath(path.win32.join(normCommon, 'worktrees'));
    const adminParent = normalizeWinPath(path.win32.dirname(adminCandidate));
    adminName = path.win32.basename(adminCandidate);
    if (
      adminParent.toLowerCase() !== expectedWorktreesParent.toLowerCase() ||
      !isSinglePathSegment(adminName)
    ) {
      return { ok: false, reason: 'admin_outside_common_worktrees' };
    }
    const adminCheck = checkDirectChildDir(expectedWorktreesParent, adminName);
    if (adminCheck.status !== 'exists' || !adminCheck.identity) {
      return { ok: false, reason: `admin_dir_${adminCheck.reason || adminCheck.status}` };
    }
    realAdminDir = adminCheck.path;
    if (normalizeWinPath(path.win32.dirname(realAdminDir)).toLowerCase() !== expectedWorktreesParent.toLowerCase()) {
      return { ok: false, reason: 'admin_outside_common_worktrees' };
    }
    adminIdentity = adminCheck.identity;
  } else {
    const adminParentCandidate = normalizeWinPath(path.win32.dirname(adminCandidate));
    adminName = path.win32.basename(adminCandidate);
    if (!isSinglePathSegment(adminName)) {
      return { ok: false, reason: 'admin_path_invalid' };
    }
    const adminCheck = checkDirectChildDir(adminParentCandidate, adminName);
    if (adminCheck.status !== 'exists' || !adminCheck.identity) {
      return { ok: false, reason: `admin_dir_${adminCheck.reason || adminCheck.status}` };
    }
    realAdminDir = adminCheck.path;
    adminIdentity = adminCheck.identity;
  }

  const commonPtrPath = normalizeWinPath(path.win32.join(realAdminDir, 'commondir'));
  commonPtrRes = readBoundedTextFileStrict({
    targetPath: commonPtrPath,
    maxBytes: 4096,
  });
  if (!commonPtrRes.ok) {
    return { ok: false, reason: `commondir_${commonPtrRes.reason}` };
  }
  const rawCommonPtr = parseSinglePointerLine(commonPtrRes.text);
  const resolvedCommon = rawCommonPtr ? resolvePointerTarget(realAdminDir, rawCommonPtr) : null;
  if (!resolvedCommon) {
    return { ok: false, reason: 'commondir_mismatch' };
  }

  if (normCommon === null) {
    const commonCheck = resolveDirWithIdentity(resolvedCommon);
    if (!commonCheck.ok) {
      return { ok: false, reason: 'commondir_invalid' };
    }
    normCommon = commonCheck.path;
    effectiveCommonIdentity = commonCheck.identity;
    const expectedWorktreesParent = normalizeWinPath(path.win32.join(normCommon, 'worktrees'));
    if (normalizeWinPath(path.win32.dirname(realAdminDir)).toLowerCase() !== expectedWorktreesParent.toLowerCase()) {
      return { ok: false, reason: 'admin_outside_common_worktrees' };
    }
  } else if (resolvedCommon.toLowerCase() !== normCommon.toLowerCase()) {
    return { ok: false, reason: 'commondir_mismatch' };
  }

  let commonSt;
  try {
    commonSt = fs.statSync(resolvedCommon, { bigint: true });
  } catch {
    return { ok: false, reason: 'commondir_identity_mismatch' };
  }
  const commonRecheckId = statIdentity(commonSt);
  if (
    !commonSt.isDirectory() ||
    !commonRecheckId ||
    !sameFileIdentity(commonRecheckId, effectiveCommonIdentity)
  ) {
    return { ok: false, reason: 'commondir_identity_mismatch' };
  }

  const gitdirPtrPath = normalizeWinPath(path.win32.join(realAdminDir, 'gitdir'));
  const gitdirPtrRes = readBoundedTextFileStrict({
    targetPath: gitdirPtrPath,
    maxBytes: MAX_META_POINTER_BYTES,
  });
  if (!gitdirPtrRes.ok) {
    return { ok: false, reason: `gitdir_${gitdirPtrRes.reason}` };
  }
  const rawGitdirPtr = parseSinglePointerLine(gitdirPtrRes.text);
  const resolvedBack = rawGitdirPtr ? resolvePointerTarget(realAdminDir, rawGitdirPtr) : null;
  if (!resolvedBack || resolvedBack.toLowerCase() !== dotGitPath.toLowerCase()) {
    return { ok: false, reason: 'gitdir_backlink_mismatch' };
  }

  return {
    ok: true,
    reason: null,
    adminName,
    adminDir: realAdminDir,
    adminIdentity,
    commonDir: normCommon,
  };
}

const RETRYABLE_WORKTREE_COLLISION_RE = /already exists|already checked out|is already registered/i;

function sanitizeErrorMessage(raw, maxLen = 240) {
  const cleaned = redactSensitiveText(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'worktree 准备失败';
  return truncateHeadTail(cleaned, maxLen);
}

function failWorktreePrepare(message, rawDetail = null) {
  const err = new Error(sanitizeErrorMessage(message, 240));
  err.code = 'worktree_prepare_failed';
  const classifyText = typeof rawDetail === 'string' && rawDetail.length > 0
    ? rawDetail
    : String(err.message || '');
  err.retryableCollision = RETRYABLE_WORKTREE_COLLISION_RE.test(classifyText);
  return err;
}

function truncateUtf8Prefix(text, maxBytes) {
  const raw = String(text ?? '');
  const buf = Buffer.from(raw, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text: raw, truncated: false };
  }
  const slice = buf.subarray(0, maxBytes);
  const validLen = trimIncompleteUtf8Tail(slice, slice.length, buf.byteLength);
  return { text: slice.subarray(0, validLen).toString('utf8'), truncated: true };
}

function requireGitStatusRelPath(rel, label = 'gitPath') {
  const normalized = normalizeGitStatusRelPath(rel);
  if (!normalized) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `${label} 返回了非法相对路径（如空路径、.. 上跳、盘符、控制字符或绝对路径）。`,
    );
  }
  return normalized;
}

function normalizeCwdRel(rawCwdRel) {
  if (typeof rawCwdRel !== 'string') return '';
  let cleaned = rawCwdRel.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2).replace(/^\/+/, '');
  }
  if (!cleaned || cleaned === '.') return '';
  return normalizeRelPath(cleaned, 'cwdRel');
}

function isInsideRootWin(candidatePath, rootPath) {
  return isWithinRootWin(normalizeWinPath(candidatePath), normalizeWinPath(rootPath));
}

function resolveCanonicalBaseDir(rawBaseDir) {
  const norm = normalizeWinPath(rawBaseDir);
  const direct = resolveRealLocalDir(norm);
  if (direct.ok) return direct.path;
  if (direct.reason !== 'missing') return norm;
  // 基目录尚不存在时沿已存在祖先展开真实路径（如 Windows 8.3 短名 os.tmpdir() = C:\Users\RUNNER~1\...），
  // 保证 getExpectedMemberSessionDir 与 ensureMemberSessionDir 始终对齐同一长路径，避免跨轮 session/resume 误判 session_dir_mismatch。
  const tail = [];
  let cur = norm;
  while (true) {
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return norm;
    tail.push(path.basename(cur));
    const check = resolveRealLocalDir(parent);
    if (check.ok) {
      return normalizeWinPath(path.join(check.path, ...tail.reverse()));
    }
    if (check.reason !== 'missing') return norm;
    cur = parent;
  }
}

export function createWorktreeManager({
  baseTempDir = DEFAULT_BASE_TEMP_DIR,
  runsDir = null,
  execGit,
  resolveExe = resolveGitExe,
  gitTimeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  maxDiffBytes = DEFAULT_DIFF_MAX_BYTES,
} = {}) {
  if (!Number.isSafeInteger(maxDiffBytes) || maxDiffBytes <= 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'maxDiffBytes 必须为正安全整数。');
  }
  const resolvedBaseDir = resolveCanonicalBaseDir(baseTempDir);
  const resolvedRunsDir = runsDir ? normalizeWinPath(runsDir) : null;
  let cachedGitExe = null;
  const repoAddLocks = new Map(); // repoKey -> Promise chain tail

  function withRepoWorktreeAddLock(lockKey, fn) {
    const key = typeof lockKey === 'string' && lockKey ? lockKey.toLowerCase() : '__global__';
    const prev = repoAddLocks.get(key) || Promise.resolve();
    const task = prev.catch(() => {}).then(fn);
    const tail = task.catch(() => {}).finally(() => {
      if (repoAddLocks.get(key) === tail) {
        repoAddLocks.delete(key);
      }
    });
    repoAddLocks.set(key, tail);
    return task;
  }

  const runGit = execGit
    ? async (args, cwd, opts = {}) => {
        const res = await callInjectedGitWithTimeout(execGit, args, cwd, {
          timeoutMs: gitTimeoutMs,
          maxStdoutBytes: opts.maxStdoutBytes,
          maxStderrBytes: opts.maxStderrBytes,
        });
        if (!res.ok) {
          if (res.reason === 'timeout') {
            throw new Error(`[worktrees] 执行 git ${args[0] || ''} 超时（${gitTimeoutMs}ms）。`);
          }
          throw res.error;
        }
        return res.value;
      }
    : (args, cwd, opts = {}) => {
        if (!cachedGitExe) cachedGitExe = resolveExe();
        return defaultExecGit(args, cwd, cachedGitExe, {
          timeoutMs: gitTimeoutMs,
          maxStdoutBytes: opts.maxStdoutBytes,
          maxStderrBytes: opts.maxStderrBytes,
          truncateOnLimit: opts.truncateOnLimit,
        });
      };

  async function runGitProbeBounded(
    args,
    cwd,
    {
      timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
      maxStdoutBytes = DEFAULT_PROBE_MAX_BYTES,
      maxStderrBytes = 16 * 1024,
      signal = null,
    } = {},
  ) {
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', exitCode: -1, stdout: '', stderr: '' };
    }
    if (execGit) {
      const callRes = await callInjectedGitWithTimeout(execGit, args, cwd, {
        timeoutMs,
        maxStdoutBytes,
        maxStderrBytes,
        signal,
      });
      if (!callRes.ok) {
        if (callRes.reason === 'error') {
          return {
            ok: false,
            reason: callRes.error?.code === 'ENOENT' ? 'git_unavailable' : 'spawn_error',
            exitCode: -1,
            stdout: '',
            stderr: '',
          };
        }
        return { ok: false, reason: callRes.reason, exitCode: -1, stdout: '', stderr: '' };
      }
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted', exitCode: -1, stdout: '', stderr: '' };
      }
      const raw = callRes.value;
      if (!raw || typeof raw !== 'object') {
        return { ok: false, reason: 'invalid_probe_result', exitCode: -1, stdout: '', stderr: '' };
      }
      const stdout = typeof raw.stdout === 'string' ? raw.stdout : '';
      const stderr = typeof raw.stderr === 'string' ? raw.stderr : '';
      if (
        Buffer.byteLength(stdout, 'utf8') > maxStdoutBytes ||
        Buffer.byteLength(stderr, 'utf8') > maxStderrBytes
      ) {
        return { ok: false, reason: 'output_truncated', exitCode: raw.exitCode ?? -1, stdout: '', stderr: '' };
      }
      return { ok: true, reason: null, exitCode: raw.exitCode ?? -1, stdout, stderr };
    }

    if (!cachedGitExe) {
      try {
        cachedGitExe = resolveExe();
      } catch {
        return { ok: false, reason: 'git_unavailable', exitCode: -1, stdout: '', stderr: '' };
      }
    }
    if (!isLocalAbsoluteWinPath(cachedGitExe)) {
      return { ok: false, reason: 'git_unavailable', exitCode: -1, stdout: '', stderr: '' };
    }
    return execGitBounded(args, cwd, cachedGitExe, {
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      signal,
    });
  }

  function ensureSafeBaseTempDir() {
    let check = resolveDirWithIdentity(resolvedBaseDir);
    if (check.ok) return check;
    if (check.reason === 'missing') {
      try {
        fs.mkdirSync(resolvedBaseDir, { recursive: true });
      } catch (err) {
        return { ok: false, reason: err?.code || 'mkdir_failed' };
      }
      check = resolveDirWithIdentity(resolvedBaseDir);
    }
    return check;
  }

  async function inspectRepoCommonDir(
    projectRoot,
    { signal = null, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, maxBytes = 16 * 1024, gitExe = null } = {},
  ) {
    const rootCheck = resolveDirWithIdentity(projectRoot);
    if (!rootCheck.ok) {
      return { ok: false, reason: rootCheck.reason === 'missing' ? 'project_root_missing' : 'project_root_unverified' };
    }
    const realProjectRoot = rootCheck.path;
    const probeGit = (args, cwd, opts) =>
      gitExe && !execGit
        ? execGitBounded(args, cwd, gitExe, opts)
        : runGitProbeBounded(args, cwd, opts);

    const topRes = await probeGit(
      ['--no-optional-locks', 'rev-parse', '--show-toplevel'],
      realProjectRoot,
      { signal, timeoutMs, maxStdoutBytes: maxBytes },
    );
    if (!topRes.ok) {
      return { ok: false, reason: topRes.reason };
    }
    if (topRes.exitCode !== 0) {
      if (/not a git repository/i.test(topRes.stderr)) {
        return { ok: false, reason: 'not_git_repo' };
      }
      return { ok: false, reason: 'rev_parse_failed' };
    }
    const rawTop = parseSinglePointerLine(topRes.stdout);
    const topCandidate = rawTop ? resolvePointerTarget(realProjectRoot, rawTop) : null;
    if (!topCandidate) {
      return { ok: false, reason: 'toplevel_invalid' };
    }
    const topCheck = resolveDirWithIdentity(topCandidate);
    if (!topCheck.ok) {
      return { ok: false, reason: 'toplevel_unverified' };
    }

    const commonRes = await probeGit(
      ['--no-optional-locks', 'rev-parse', '--git-common-dir'],
      realProjectRoot,
      { signal, timeoutMs, maxStdoutBytes: maxBytes },
    );
    if (!commonRes.ok) {
      return { ok: false, reason: commonRes.reason };
    }
    if (commonRes.exitCode !== 0) {
      return { ok: false, reason: 'common_dir_failed' };
    }
    const rawCommon = parseSinglePointerLine(commonRes.stdout);
    const commonCandidate = rawCommon ? resolvePointerTarget(realProjectRoot, rawCommon) : null;
    if (!commonCandidate) {
      return { ok: false, reason: 'common_dir_invalid' };
    }
    const commonCheck = resolveDirWithIdentity(commonCandidate);
    if (!commonCheck.ok) {
      return { ok: false, reason: 'common_dir_unverified' };
    }

    return {
      ok: true,
      reason: null,
      projectRoot: realProjectRoot,
      gitTopLevel: topCheck.path,
      isRepoRoot: topCheck.path.toLowerCase() === realProjectRoot.toLowerCase(),
      gitCommonDir: commonCheck.path,
      commonIdentity: commonCheck.identity,
    };
  }

  async function captureWorktreeLifecycle({ realProjectRoot, basePath, childName }) {
    try {
      const wtCheck = checkDirectChildDir(basePath, childName);
      if (wtCheck.status !== 'exists' || !wtCheck.identity) {
        return null;
      }
      const commonInfo = await inspectRepoCommonDir(realProjectRoot);
      if (!commonInfo.ok) {
        return null;
      }
      const links = inspectWorktreeMetadataLinks({
        worktreePath: wtCheck.path,
        commonDir: commonInfo.gitCommonDir,
        commonIdentity: commonInfo.commonIdentity,
      });
      if (!links.ok) {
        return null;
      }
      const validated = validateWorktreeLifecycle({
        v: 1,
        gitCommonDir: commonInfo.gitCommonDir,
        commonIdentity: commonInfo.commonIdentity,
        adminName: links.adminName,
        adminIdentity: links.adminIdentity,
        treeIdentity: wtCheck.identity,
      });
      return validated.status === 'valid' ? validated.lifecycle : null;
    } catch {
      return null;
    }
  }

  function assertRunId(runId) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(runId)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'runId 包含非法路径字符。');
    }
  }

  function createIsolatedGeminiDir(runId) {
    assertRunId(runId);
    fs.mkdirSync(resolvedBaseDir, { recursive: true });
    const isolatedGeminiDir = normalizeWinPath(path.join(resolvedBaseDir, `gemini-${runId}`));
    fs.mkdirSync(isolatedGeminiDir);
    return isolatedGeminiDir;
  }

  function getCanonicalBaseChild(baseRealPath, targetChildPath) {
    return normalizeWinPath(path.win32.join(baseRealPath, path.win32.basename(targetChildPath)));
  }

  function matchesExpectedBaseChild(normStored, expected, baseRealPath) {
    const expectedName = path.win32.basename(expected).toLowerCase();
    if (path.win32.basename(normStored).toLowerCase() !== expectedName) {
      return false;
    }
    const storedLower = normStored.toLowerCase();
    if (storedLower === expected.toLowerCase()) return true;
    if (!baseRealPath) return false;
    const canonicalExpected = getCanonicalBaseChild(baseRealPath, expected);
    if (storedLower === canonicalExpected.toLowerCase()) return true;
    const storedCheck = resolveRealLocalDir(normStored);
    return storedCheck.ok && storedCheck.path.toLowerCase() === canonicalExpected.toLowerCase();
  }

  function assertResolvedChildMatchesExpected(resolvedPath, canonicalExpected, label, { requireExisting = false, action = '操作' } = {}) {
    if (resolvedPath.toLowerCase() !== canonicalExpected.toLowerCase()) {
      const msg = `${label}真实目录与预期子目录不一致（预期 ${canonicalExpected}，实际 ${resolvedPath}），拒绝${action}。`;
      if (requireExisting) {
        const err = new Error(msg);
        err.code = 'resume_failed';
        throw err;
      }
      throw new ContractError(ERROR_CODES.INVALID_INPUT, msg);
    }
  }

  function ensurePersistentGeminiDir(expected, label, { requireExisting = false, expectedPath = null } = {}) {
    if (!requireExisting) {
      fs.mkdirSync(resolvedBaseDir, { recursive: true });
    }
    const baseCheck = resolveRealLocalDir(resolvedBaseDir);
    const baseRealPath = baseCheck.ok ? baseCheck.path : null;

    if (expectedPath !== null && expectedPath !== undefined && String(expectedPath).trim().length > 0) {
      let normStored;
      try {
        normStored = normalizeWinPath(String(expectedPath));
      } catch {
        const err = new ContractError(ERROR_CODES.INVALID_INPUT, `${label}记录格式非法。`);
        if (requireExisting) err.code = 'resume_failed';
        throw err;
      }
      if (!matchesExpectedBaseChild(normStored, expected, baseRealPath)) {
        const err = new Error(
          `${label}归属不匹配（期望 ${expected}，记录 ${normStored}），拒绝复用。`,
        );
        err.code = requireExisting ? 'resume_failed' : ERROR_CODES.INVALID_INPUT;
        throw err;
      }
    }

    if (!baseCheck.ok) {
      const err = new Error(`隔离基目录不可用（${baseCheck.reason}）：${resolvedBaseDir}`);
      err.code = requireExisting ? 'resume_failed' : ERROR_CODES.INVALID_INPUT;
      throw err;
    }

    const canonicalExpected = getCanonicalBaseChild(baseCheck.path, expected);
    let dirCheck = resolveRealLocalDir(expected);
    if (requireExisting) {
      if (!dirCheck.ok) {
        const err = new Error(
          dirCheck.reason === 'missing'
            ? `${label}已缺失（${expected}），续聊现场丢失，拒绝静默重建空目录。`
            : `${label}不可用（${dirCheck.reason}）：${expected}`,
        );
        err.code = 'resume_failed';
        throw err;
      }
    } else if (!dirCheck.ok) {
      if (dirCheck.reason !== 'missing') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `${label}不可用（${dirCheck.reason}）：${expected}`,
        );
      }
      fs.mkdirSync(expected, { recursive: true });
      dirCheck = resolveRealLocalDir(expected);
      if (!dirCheck.ok) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `新建${label}失败（${dirCheck.reason}）：${expected}`,
        );
      }
    }
    assertResolvedChildMatchesExpected(dirCheck.path, canonicalExpected, label, {
      requireExisting,
      action: '复用',
    });
    return dirCheck.path;
  }

  function cleanupPersistentGeminiDir(expected, label, storedDir = null) {
    const baseCheck = resolveRealLocalDir(resolvedBaseDir);
    const baseRealPath = baseCheck.ok ? baseCheck.path : null;

    if (storedDir !== null && storedDir !== undefined && String(storedDir).trim().length > 0) {
      let normStored;
      try {
        normStored = normalizeWinPath(String(storedDir));
      } catch {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `拒绝清理格式非法的${label}。`);
      }
      if (!matchesExpectedBaseChild(normStored, expected, baseRealPath)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `拒绝清理归属不匹配的${label}（期望 ${expected}，记录 ${normStored}）。`,
        );
      }
    }

    if (!baseCheck.ok) {
      if (baseCheck.reason === 'missing') return;
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `隔离基目录异常（${baseCheck.reason}），拒绝清理${label}。`);
    }
    const canonicalExpected = getCanonicalBaseChild(baseCheck.path, expected);
    const dirCheck = resolveRealLocalDir(expected);
    if (!dirCheck.ok) {
      if (dirCheck.reason === 'missing') return;
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `${label}不可用（${dirCheck.reason}），拒绝清理：${expected}`,
      );
    }
    assertResolvedChildMatchesExpected(dirCheck.path, canonicalExpected, label, {
      requireExisting: false,
      action: '清理',
    });
    fs.rmSync(dirCheck.path, { recursive: true, force: true });
  }

  /**
   * 采集项目根目录当前 Git 状态快照（使用 -uall 展开未跟踪文件路径）。
   */
  async function inspectGitStatus(projectRoot) {
    const rootCheck = resolveRealLocalDir(projectRoot);
    if (!rootCheck.ok) {
      return {
        ok: false,
        isGitRepo: null,
        gitTopLevel: null,
        projectRelPrefix: '',
        entries: {},
        error: 'project_root_invalid',
      };
    }
    const realProjectRoot = rootCheck.path;
    let topRes;
    try {
      topRes = await runGit(['rev-parse', '--show-toplevel'], realProjectRoot);
    } catch {
      return {
        ok: false,
        isGitRepo: null,
        gitTopLevel: null,
        projectRelPrefix: '',
        entries: {},
        error: 'git_rev_parse_failed',
      };
    }
    if (!topRes || topRes.exitCode !== 0) {
      const stderrText = String(topRes?.stderr || '');
      if (/not a git repository/i.test(stderrText)) {
        return {
          ok: true,
          isGitRepo: false,
          gitTopLevel: null,
          projectRelPrefix: '',
          entries: {},
        };
      }
      return {
        ok: false,
        isGitRepo: null,
        gitTopLevel: null,
        projectRelPrefix: '',
        entries: {},
        error: 'git_rev_parse_failed',
      };
    }
    const rawTop = String(topRes.stdout || '').trim();
    if (!rawTop) {
      return {
        ok: false,
        isGitRepo: null,
        gitTopLevel: null,
        projectRelPrefix: '',
        entries: {},
        error: 'git_rev_parse_empty',
      };
    }

    let realTop;
    try {
      realTop = normalizeWinPath(realpathSafe(normalizeWinPath(rawTop)));
    } catch {
      return {
        ok: false,
        isGitRepo: true,
        gitTopLevel: null,
        projectRelPrefix: '',
        entries: {},
        error: 'git_toplevel_unresolvable',
      };
    }

    let projectRelPrefix = '';
    if (realProjectRoot.toLowerCase() !== realTop.toLowerCase() && isInsideRootWin(realProjectRoot, realTop)) {
      const rawRel = path.win32.relative(realTop, realProjectRoot).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const parsedPrefix = normalizeGitStatusRelPath(rawRel);
      if (!parsedPrefix) {
        return {
          ok: false,
          isGitRepo: true,
          gitTopLevel: realTop,
          projectRelPrefix: '',
          entries: {},
          error: 'git_path_unparseable',
        };
      }
      projectRelPrefix = parsedPrefix;
    }

    let statusRes;
    try {
      statusRes = await runGit(['status', '--porcelain', '-z', '-uall'], realProjectRoot);
    } catch {
      return {
        ok: false,
        isGitRepo: true,
        gitTopLevel: realTop,
        projectRelPrefix,
        entries: {},
        error: 'git_status_failed',
      };
    }
    if (!statusRes || statusRes.exitCode !== 0) {
      return {
        ok: false,
        isGitRepo: true,
        gitTopLevel: realTop,
        projectRelPrefix,
        entries: {},
        error: 'git_status_failed',
      };
    }

    const parsedStatus = parsePorcelainStatusZStrict(statusRes.stdout);
    if (!parsedStatus.ok) {
      return {
        ok: false,
        isGitRepo: true,
        gitTopLevel: realTop,
        projectRelPrefix,
        entries: {},
        error: 'git_path_unparseable',
      };
    }

    const entries = Object.create(null);
    for (const item of parsedStatus.entries) {
      const pathsToTrack = item.oldPath !== undefined ? [item.path, item.oldPath] : [item.path];
      for (const rawRel of pathsToTrack) {
        const rel = normalizeGitStatusRelPath(rawRel);
        if (!rel) {
          return {
            ok: false,
            isGitRepo: true,
            gitTopLevel: realTop,
            projectRelPrefix,
            entries: {},
            error: 'git_path_unparseable',
          };
        }
        const resolvedCandidate = path.resolve(realTop, ...rel.split('/'));
        if (!isInsideRootWin(resolvedCandidate, realTop)) {
          return {
            ok: false,
            isGitRepo: true,
            gitTopLevel: realTop,
            projectRelPrefix,
            entries: {},
            error: 'git_path_unparseable',
          };
        }
        let size = null;
        let mtimeMs = null;
        try {
          const st = fs.lstatSync(resolvedCandidate);
          if (st.isFile()) {
            size = st.size;
            mtimeMs = Math.trunc(st.mtimeMs);
          }
        } catch {}
        entries[rel] = { status: item.status, size, mtimeMs };
      }
    }
    return {
      ok: true,
      isGitRepo: true,
      gitTopLevel: realTop,
      projectRelPrefix,
      entries,
    };
  }

  async function runPrepareGit(args, cwd, stageLabel) {
    let res;
    try {
      res = await runGit(args, cwd);
    } catch (err) {
      const rawErr = String(err?.message || err);
      throw failWorktreePrepare(`[worktrees] ${stageLabel}失败: ${rawErr}`, rawErr);
    }
    if (!res || res.exitCode !== 0) {
      const detail = (res?.stderr || res?.stdout || `exitCode=${res?.exitCode ?? 'unknown'}`).trim();
      throw failWorktreePrepare(`[worktrees] ${stageLabel}失败: ${detail}`, detail);
    }
    return res;
  }

  async function prepareWorktree({
    projectRoot,
    cwd = null,
    cwdRel: explicitCwdRel = null,
    repoKey: explicitRepoKey = null,
    plannedBaselineCommit = null,
    plannedWorktreePath = null,
    runId,
    scope = [],
  }) {
    assertRunId(runId);
    const normalizedUserScope = Array.isArray(scope)
      ? scope.map((s) => normalizeRelPath(s, 'scope'))
      : [];

    const targetDirInput = typeof cwd === 'string' && cwd.trim() ? cwd : projectRoot;
    const rootCheck = resolveRealExistingDir(targetDirInput);
    if (!rootCheck.ok) {
      throw failWorktreePrepare(`[worktrees] 工作目录校验失败（${rootCheck.reason}）：${rootCheck.message}`);
    }
    const realCwd = rootCheck.path;

    const topRes = await runPrepareGit(['rev-parse', '--show-toplevel'], realCwd, '校验 Git 仓库根目录');
    const rawTop = topRes.stdout.trim();
    if (!rawTop) {
      throw failWorktreePrepare('[worktrees] 校验 Git 仓库根目录失败：输出为空。');
    }
    const topCheck = resolveRealExistingDir(rawTop);
    if (!topCheck.ok) {
      throw failWorktreePrepare(`[worktrees] 解析 Git 仓库根目录失败（${topCheck.reason}）：${topCheck.message}`);
    }
    const realTop = topCheck.path;

    // 取消非 Git 根子目录硬拒：自动计算并严格校验 explicitCwdRel（防 .. 越界或与 cwd 不一致），子目录 scope 统一加前缀 ${cwdRel}/ 与 Git 顶层输出比对
    const computedCwdRel = computeCwdRel(realTop, realCwd);
    if (computedCwdRel === null) {
      throw failWorktreePrepare('[worktrees] 无法将工作目录换算为 Git 顶层相对坐标。');
    }
    let cwdRel = computedCwdRel;
    if (typeof explicitCwdRel === 'string' && explicitCwdRel.trim()) {
      let normExplicit;
      try {
        normExplicit = normalizeRelPath(explicitCwdRel.trim(), 'cwdRel');
      } catch (relErr) {
        throw failWorktreePrepare(`[worktrees] 非法子目录坐标 cwdRel：${relErr?.message || explicitCwdRel}`);
      }
      const cmpA = process.platform === 'win32' ? normExplicit.toLowerCase() : normExplicit;
      const cmpB = process.platform === 'win32' ? computedCwdRel.toLowerCase() : computedCwdRel;
      if (cmpA !== cmpB) {
        throw failWorktreePrepare(`[worktrees] 显式 cwdRel（${normExplicit}）与工作目录实测相对坐标（${computedCwdRel}）不一致。`);
      }
      cwdRel = computedCwdRel;
    }
    const effectiveScope = normalizedUserScope.map((s) => toCheckoutRelPath(s, cwdRel));

    const requestedCommit =
      typeof plannedBaselineCommit === 'string' && plannedBaselineCommit.trim()
        ? plannedBaselineCommit.trim()
        : null;
    const headRes = requestedCommit
      ? await runPrepareGit(['rev-parse', '--verify', `${requestedCommit}^{commit}`], realTop, '校验计划基线提交')
      : await runPrepareGit(['rev-parse', 'HEAD'], realTop, '读取 HEAD 基线提交');
    const commitRef = headRes.stdout.trim();
    if (!commitRef) {
      throw failWorktreePrepare('[worktrees] 读取基线提交失败：输出为空。');
    }

    // 在执行 git worktree add 之前预检基线 HEAD 是否存在目标子目录，缺失即提前失败，绝不泄漏孤儿 worktree 到磁盘与 .git/worktrees/
    if (cwdRel) {
      const lsTreeRes = await runPrepareGit(['ls-tree', '-d', commitRef, '--', cwdRel], realTop, '预检基线子目录');
      if (!String(lsTreeRes.stdout || '').trim()) {
        const prePlanned =
          typeof plannedWorktreePath === 'string' && plannedWorktreePath.trim()
            ? normalizeWinPath(plannedWorktreePath.trim())
            : normalizeWinPath(path.win32.join(resolvedBaseDir, `wt-${runId}`));
        const subErr = failWorktreePrepare(
          `[worktrees] 已拒绝退回直写：子目录 ${cwdRel} 在基线提交 ${commitRef.slice(0, 12)} 中不存在（计划工作树：${prePlanned}）。`,
        );
        subErr.plannedWorktreePath = prePlanned;
        subErr.baselineCommit = commitRef;
        throw subErr;
      }
    }

    let repoKey = typeof explicitRepoKey === 'string' && explicitRepoKey.trim() ? explicitRepoKey : null;
    if (!repoKey) {
      try {
        const commonRes = await runGit(['rev-parse', '--git-common-dir'], realTop);
        if (commonRes?.exitCode === 0 && commonRes.stdout?.trim()) {
          const rawCommon = commonRes.stdout.trim();
          const pathApi = /^[A-Za-z]:[\\/]/.test(realTop) ? path.win32 : path.posix;
          const absCommon = pathApi.isAbsolute(rawCommon) ? rawCommon : pathApi.resolve(realTop, rawCommon);
          const commonCheck = resolveRealExistingDir(absCommon);
          repoKey = computeRepoKey(commonCheck.ok ? commonCheck.path : absCommon);
        }
      } catch {}
    }

    const statusRes = await runPrepareGit(['status', '--porcelain', '-z'], realTop, '读取仓库状态');
    const parsedStatus = parsePorcelainStatusZStrict(statusRes.stdout);
    if (!parsedStatus.ok) {
      throw failWorktreePrepare('[worktrees] 解析仓库状态失败：git status 输出截断或格式异常。');
    }
    const dirtyFileSet = new Set();
    for (const entry of parsedStatus.entries) {
      const candidates = entry.oldPath ? [entry.path, entry.oldPath] : [entry.path];
      for (const rawPath of candidates) {
        const cleanRel = normalizeGitStatusRelPath(rawPath);
        if (!cleanRel) {
          throw failWorktreePrepare('[worktrees] 解析仓库状态失败：检测到无法安全解释的相对路径。');
        }
        const absPath = normalizeWinPath(path.win32.join(realTop, cleanRel.replace(/\//g, '\\')));
        if (!isInsideRootWin(absPath, realTop)) {
          throw failWorktreePrepare('[worktrees] 解析仓库状态失败：检测到超出 Git 顶层目录的路径条目。');
        }
        dirtyFileSet.add(cleanRel);
      }
    }
    const dirtyFiles = [...dirtyFileSet];
    const dirtyScopedFiles =
      effectiveScope.length === 0
        ? [...dirtyFiles]
        : dirtyFiles.filter((p) => isDirtyMatchScope(p, effectiveScope));

    const baseCheck = ensureSafeBaseTempDir();
    if (!baseCheck.ok) {
      throw failWorktreePrepare(`[worktrees] 隔离工作树基目录校验失败（${baseCheck.detail || baseCheck.reason}）。`);
    }

    const addLockKey = repoKey || foldPathForCompare(realTop);
    const { worktreePath, childName } = await withRepoWorktreeAddLock(addLockKey, async () => {
      const baseChildName =
        typeof plannedWorktreePath === 'string' && plannedWorktreePath.trim()
          ? path.win32.basename(normalizeWinPath(plannedWorktreePath.trim()))
          : `wt-${runId}`;
      const maxAttempts = 5;
      let lastErr = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const candidateName = attempt === 0 ? baseChildName : `${baseChildName}-${attempt + 1}`;
        if (!isSinglePathSegment(candidateName)) {
          throw failWorktreePrepare('[worktrees] 工作树目标目录名非法。');
        }
        const preTargetCheck = checkDirectChildDir(baseCheck.path, candidateName);
        if (preTargetCheck.status !== 'missing') {
          if (attempt < maxAttempts - 1) {
            lastErr = failWorktreePrepare(
              `[worktrees] 目标工作树目录已存在（${candidateName}），尝试下一个候选路径。`,
            );
            continue;
          }
          throw failWorktreePrepare(
            `[worktrees] 目标工作树目录已存在或不可核验（${preTargetCheck.status}/${preTargetCheck.reason}），拒绝复用预置同名目录。`,
          );
        }
        const candidatePath = normalizeWinPath(path.win32.join(baseCheck.path, candidateName));
        try {
          await runPrepareGit(
            ['worktree', 'add', '--detach', candidatePath, commitRef],
            realTop,
            '创建隔离 worktree',
          );
          return { worktreePath: candidatePath, childName: candidateName };
        } catch (err) {
          lastErr = err;
          if (err?.retryableCollision === true && attempt < maxAttempts - 1) {
            continue;
          }
          err.plannedWorktreePath = candidatePath;
          throw err;
        }
      }
      throw lastErr || failWorktreePrepare('[worktrees] 创建隔离 worktree 失败：候选路径全部冲突。');
    });

    // 子目录校验：若 cwdRel !== '' 且子目录仅存在于未提交现场而在基线 HEAD 缺失，显式失败并保留 plannedWorktreePath 说明（绝不退回直写）
    const worktreeCwd = cwdRel
      ? normalizeWinPath(path.win32.join(worktreePath, ...cwdRel.split('/')))
      : worktreePath;
    if (cwdRel && !isInsideRootWin(worktreeCwd, worktreePath)) {
      const boundErr = failWorktreePrepare(`[worktrees] 子目录执行路径越出工作树边界：${cwdRel}`);
      boundErr.plannedWorktreePath = worktreePath;
      boundErr.baselineCommit = commitRef;
      throw boundErr;
    }
    if (cwdRel) {
      let subExists = false;
      try {
        subExists = fs.statSync(worktreeCwd).isDirectory();
      } catch {
        subExists = false;
      }
      if (!subExists) {
        const subErr = failWorktreePrepare(
          `[worktrees] 已拒绝退回直写：子目录 ${cwdRel} 在基线提交 ${commitRef.slice(0, 12)} 中不存在（计划工作树：${worktreePath}）。`,
        );
        subErr.plannedWorktreePath = worktreePath;
        subErr.baselineCommit = commitRef;
        throw subErr;
      }
    }

    const worktreeLifecycle = await captureWorktreeLifecycle({
      realProjectRoot: realTop,
      basePath: baseCheck.path,
      childName,
    });

    return {
      dirtyScopedFiles,
      worktreePath,
      worktreeCwd,
      cwdRel,
      checkoutRoot: realTop,
      repoKey,
      baseline: {
        projectRoot: realTop,
        cwd: realCwd,
        cwdRel,
        commitRef,
        dirtyFiles,
        worktreePath,
        worktreeCwd,
      },
      ...(worktreeLifecycle ? { worktreeLifecycle } : {}),
    };
  }

  async function inspectChanges({ worktreePath, baselineCommit, scope = [], cwdRel = '' }) {
    if (typeof baselineCommit !== 'string' || baselineCommit.trim().length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'inspectChanges 必须提供 baselineCommit。');
    }
    const normWt = normalizeWinPath(worktreePath);
    const cleanCwdRel = normalizeCwdRel(cwdRel);
    const normalizedScope = Array.isArray(scope)
      ? scope.map((s) => toCheckoutRelPath(normalizeRelPath(s, 'scope'), cleanCwdRel))
      : [];
    const hasScope = normalizedScope.length > 0;

    // 仅以 git diff --name-status -z <baselineCommit> 与 git ls-files --others 构建交付变更，
    // 不再混入 git status --porcelain 纯暂存态，消灭 AD tmp.txt 虚假删除。
    const diffNameRes = await runGit(['diff', '--name-status', '-z', baselineCommit], normWt);
    if (diffNameRes.exitCode !== 0) throw new Error(`[worktrees] 读取 diff --name-status 失败: ${diffNameRes.stderr.trim()}`);

    const untrackedRes = await runGit(['ls-files', '--others', '--exclude-standard', '-z'], normWt);
    if (untrackedRes.exitCode !== 0) throw new Error(`[worktrees] 读取未跟踪文件列表失败: ${untrackedRes.stderr.trim()}`);

    const changedSet = new Set();
    const addedSet = new Set();
    const deletedSet = new Set();
    const trackedInScopeSet = new Set();
    const scopeGaps = [];
    const markChanged = (p) => {
      if (!addedSet.has(p) && !deletedSet.has(p)) changedSet.add(p);
    };
    const markAdded = (p) => {
      deletedSet.delete(p);
      changedSet.delete(p);
      addedSet.add(p);
    };
    const markDeleted = (p) => {
      addedSet.delete(p);
      changedSet.delete(p);
      deletedSet.add(p);
    };

    // 先应用 diff --name-status（同步识别跨范围 rename/copy 并记录缺口）
    for (const { status, path: p, oldPath } of parseNameStatusZ(diffNameRes.stdout)) {
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldP = requireGitStatusRelPath(oldPath || '', 'gitOldPath');
        const newP = requireGitStatusRelPath(p, 'gitNewPath');
        if (status.startsWith('R')) markDeleted(oldP);
        markAdded(newP);
        if (hasScope) {
          const oldIn = isPathInScope(oldP, normalizedScope);
          const newIn = isPathInScope(newP, normalizedScope);
          if (oldIn !== newIn) {
            // 跨范围 rename/copy：当源路径在范围外时，不将其作为补丁路径展开以免把越界旧内容夹带进 diff.patch
            if (oldIn && !newIn) trackedInScopeSet.add(oldP);
            appendUniqueScopeGap(scopeGaps, {
              kind: status.startsWith('R') ? 'cross_scope_rename' : 'cross_scope_copy',
              status,
              oldPath: oldP,
              newPath: newP,
              oldInScope: oldIn,
              newInScope: newIn,
              reason: oldIn ? 'target_out_of_scope' : 'source_out_of_scope',
            });
          } else if (oldIn && newIn) {
            trackedInScopeSet.add(oldP);
            trackedInScopeSet.add(newP);
          }
        }
        continue;
      }
      const relP = requireGitStatusRelPath(p, 'gitPath');
      if (status === 'A') markAdded(relP);
      else if (status === 'D') markDeleted(relP);
      else markChanged(relP);
      if (hasScope && isPathInScope(relP, normalizedScope)) {
        trackedInScopeSet.add(relP);
      }
    }

    // 再应用未跟踪文件：若同路径既在 deletedSet 又真实作为未跟踪文件存在磁盘，移出 deletedSet 并记入 addedSet
    const untrackedFiles = parseNulPathsZ(untrackedRes.stdout);
    for (const u of untrackedFiles) {
      const normU = requireGitStatusRelPath(u, 'gitUntrackedPath');
      markAdded(normU);
    }

    for (const a of addedSet) changedSet.delete(a);

    const allChanged = Array.from(changedSet).sort();
    const allAdded = Array.from(addedSet).sort();
    const allDeleted = Array.from(deletedSet).sort();
    const outOfScope = hasScope
      ? [...new Set([...allChanged, ...allAdded, ...allDeleted].filter((p) => !isPathInScope(p, normalizedScope)))].sort()
      : [];
    const changed = hasScope ? allChanged.filter((p) => isPathInScope(p, normalizedScope)) : allChanged;
    const added = hasScope ? allAdded.filter((p) => isPathInScope(p, normalizedScope)) : allAdded;
    const deleted = hasScope ? allDeleted.filter((p) => isPathInScope(p, normalizedScope)) : allDeleted;

    let rawDiff = '';
    let diffTruncated = false;
    const diffExecOpts = {
      maxStdoutBytes: maxDiffBytes,
      truncateOnLimit: true,
    };
    if (!hasScope) {
      const rawDiffRes = await runGit(['diff', baselineCommit], normWt, diffExecOpts);
      const bounded = truncateUtf8Prefix(rawDiffRes.stdout, maxDiffBytes);
      diffTruncated = Boolean(rawDiffRes.truncated || bounded.truncated);
      if (!diffTruncated && rawDiffRes.exitCode !== 0) {
        throw new Error(`[worktrees] 读取 diff 失败: ${rawDiffRes.stderr.trim()}`);
      }
      rawDiff = bounded.text;
    } else if (trackedInScopeSet.size === 0 && (outOfScope.length > 0 || scopeGaps.length > 0)) {
      // inScope 无任何可安全裁剪的追踪改动且存在越界改动或跨范围缺口时，直接返回空补丁，绝不回退全量 diff
      rawDiff = '';
    } else {
      const diffPathspecs = trackedInScopeSet.size > 0
        ? Array.from(trackedInScopeSet).sort()
        : normalizedScope;
      const needsLiteralPathspecs = diffPathspecs.some((p) => /[*?[\]]|^:/.test(p));
      const diffArgs = needsLiteralPathspecs
        ? ['--literal-pathspecs', 'diff', '--no-renames', baselineCommit, '--', ...diffPathspecs]
        : ['diff', '--no-renames', baselineCommit, '--', ...diffPathspecs];
      const rawDiffRes = await runGit(diffArgs, normWt, diffExecOpts);
      const bounded = truncateUtf8Prefix(rawDiffRes.stdout, maxDiffBytes);
      diffTruncated = Boolean(rawDiffRes.truncated || bounded.truncated);
      if (!diffTruncated && rawDiffRes.exitCode !== 0) {
        throw new Error(`[worktrees] 读取 diff 失败: ${rawDiffRes.stderr.trim()}`);
      }
      rawDiff = filterUnifiedDiffByScope(bounded.text, normalizedScope, scopeGaps, {
        hasOutOfScope: outOfScope.length > 0,
        hasInScopeTracked: trackedInScopeSet.size > 0,
      });
    }

    return {
      changed,
      added,
      deleted,
      outOfScope,
      rawDiff,
      cwdRel: cleanCwdRel,
      scopeClipped: true,
      ...(diffTruncated ? { diffTruncated: true, diffMaxBytes: maxDiffBytes } : {}),
      ...(hasScope ? { scope: normalizedScope } : {}),
      ...(scopeGaps.length > 0 ? { scopeGaps } : {}),
    };
  }

  function artifactDirFor(runId, overrideRunsDir) {
    assertRunId(runId);
    const targetBase = overrideRunsDir
      ? normalizeWinPath(overrideRunsDir)
      : resolvedRunsDir || path.join(resolvedBaseDir, 'runs');
    return normalizeWinPath(path.join(targetBase, runId));
  }

  async function freezeBeforeImages(artifactDir, beforeImages = []) {
    const beforeEvidences = [];
    for (let i = 0; i < beforeImages.length && i < 4; i += 1) {
      const img = beforeImages[i];
      if (!img) continue;
      const ext = img.mimeType === 'image/jpeg' ? '.jpg' : '.png';
      if (!Buffer.isBuffer(img.buffer)) continue;
      if (img.buffer.length > MAX_EVIDENCE_IMAGE_BYTES) {
        throw new ContractError(ERROR_CODES.TOO_LARGE, `输入图片超出大小限制：${img.assetId || i + 1}`);
      }
      const buf = img.buffer;
      const safeAsset = String(img.assetId || `before-${i + 1}`).replace(/[^a-zA-Z0-9._-]/g, '_');
      const frozenPath = normalizeWinPath(path.join(artifactDir, `before-${i + 1}-${safeAsset}${ext}`));
      await fs.promises.writeFile(frozenPath, buf);
      beforeEvidences.push({
        id: img.assetId || `before-${i + 1}`,
        kind: 'before',
        label: `输入图片 ${safeAsset}`.slice(0, 120),
        locator: frozenPath,
      });
    }
    return beforeEvidences;
  }

  async function freezeReport({ runId, runsDir: overrideRunsDir = null, reportText = '', beforeImages = [] }) {
    const artifactDir = artifactDirFor(runId, overrideRunsDir);
    await fs.promises.mkdir(artifactDir, { recursive: true });
    const trimmedReport = String(reportText || '').replace(/\0/g, '').trim();
    let reportPath = null;
    let reportBytes = 0;
    if (trimmedReport) {
      reportPath = normalizeWinPath(path.join(artifactDir, 'report.md'));
      await fs.promises.writeFile(reportPath, trimmedReport, 'utf8');
      reportBytes = Buffer.byteLength(trimmedReport, 'utf8');
    }
    const beforeEvidences = await freezeBeforeImages(artifactDir, beforeImages);
    return { artifactDir, reportPath, reportBytes, beforeEvidences };
  }

  async function freezeArtifacts({
    runId,
    runsDir: overrideRunsDir = null,
    worktreePath,
    changes,
    scope = null,
    cwdRel = '',
    reportText = '',
    beforeImages = [],
  }) {
    const normWt = normalizeWinPath(worktreePath);
    const artifactDir = artifactDirFor(runId, overrideRunsDir);
    await fs.promises.mkdir(artifactDir, { recursive: true });

    const changeSet = changes || {};
    const rawChanged = Array.isArray(changeSet.changed) ? changeSet.changed : [];
    const rawAdded = Array.isArray(changeSet.added) ? changeSet.added : [];
    const rawDeleted = Array.isArray(changeSet.deleted) ? changeSet.deleted : [];
    const initialOutOfScope = Array.isArray(changeSet.outOfScope) ? changeSet.outOfScope : [];
    const scopeGaps = Array.isArray(changeSet.scopeGaps) ? [...changeSet.scopeGaps] : [];

    const cleanCwdRel = normalizeCwdRel(cwdRel);
    const effectiveScope = Array.isArray(scope) && scope.length > 0
      ? scope.map((s) => toCheckoutRelPath(normalizeRelPath(s, 'scope'), cleanCwdRel))
      : (Array.isArray(changeSet.scope) && changeSet.scope.length > 0
          ? changeSet.scope.map((s) => normalizeRelPath(s, 'scope'))
          : []);
    const hasScope = effectiveScope.length > 0;
    const clippedScope = Array.isArray(changeSet.scope) ? changeSet.scope : [];
    const sameClippedScope =
      changeSet.scopeClipped === true &&
      normalizeMatchCase(changeSet.cwdRel ?? '') === normalizeMatchCase(cleanCwdRel) &&
      effectiveScope.length === clippedScope.length &&
      effectiveScope.every((s, idx) => normalizeMatchCase(s) === normalizeMatchCase(clippedScope[idx]));

    let changed = rawChanged;
    let added = rawAdded;
    let deleted = rawDeleted;
    let outOfScope = initialOutOfScope;
    if (hasScope && !sameClippedScope) {
      const oosSet = new Set(initialOutOfScope);
      changed = [];
      for (const p of rawChanged) {
        if (isPathInScope(p, effectiveScope)) changed.push(p);
        else oosSet.add(p);
      }
      added = [];
      for (const p of rawAdded) {
        if (isPathInScope(p, effectiveScope)) added.push(p);
        else oosSet.add(p);
      }
      deleted = [];
      for (const p of rawDeleted) {
        if (isPathInScope(p, effectiveScope)) deleted.push(p);
        else oosSet.add(p);
      }
      outOfScope = Array.from(oosSet).sort();
    }

    const addedDir = path.join(artifactDir, 'added');
    const addedFiles = [];
    let realWt = null;
    const wtRootCheck = resolveRealLocalDir(normWt);
    if (wtRootCheck.ok) {
      realWt = wtRootCheck.path;
    } else if (added.length > 0) {
      throw new Error(`[worktrees] 工作树根目录不可用，无法冻结新增文件：${wtRootCheck.reason || 'unavailable'}`);
    }

    for (const rel of added) {
      const normRel = requireGitStatusRelPath(rel, 'addedFile');
      const srcPath = path.join(realWt, ...normRel.split('/'));
      const res = readBoundedFileSync({
        targetPath: srcPath,
        maxBytes: MAX_FROZEN_ADDED_FILE_BYTES,
      });
      if (!res.ok) {
        if (res.reason === 'missing') {
          throw new Error(`[worktrees] 新增文件缺失或不可解析：${normRel}`);
        }
        if (res.reason === 'not_file') {
          throw new Error(`[worktrees] 新增文件不是普通文件：${normRel}`);
        }
        throw new Error(`[worktrees] 读取新增文件失败：${normRel}（${res.reason || 'unknown'}）`);
      }
      // 保留 normRel 末段尾随空白（如 'a.txt ' 或 'a.txt\u3000'），避免 normalizeWinPath trim 后覆盖同名文件。
      const frozenPath = path.join(addedDir, ...normRel.split('/'));
      await fs.promises.mkdir(path.dirname(frozenPath), { recursive: true });
      await fs.promises.writeFile(frozenPath, res.buffer);
      addedFiles.push({
        path: normRel,
        frozenPath,
        truncated: res.fileSize > MAX_FROZEN_ADDED_FILE_BYTES,
        bytes: res.fileSize,
      });
    }

    const filteredDiff = hasScope && !sameClippedScope
      ? filterUnifiedDiffByScope(changeSet.rawDiff ?? '', effectiveScope, scopeGaps, {
          hasOutOfScope: outOfScope.length > 0,
          hasInScopeTracked: changed.length > 0 || deleted.length > 0,
        })
      : String(changeSet.rawDiff ?? '');
    const diffTruncated = changeSet.diffTruncated === true;
    const diffMaxBytes =
      Number.isSafeInteger(changeSet.diffMaxBytes) && changeSet.diffMaxBytes > 0
        ? changeSet.diffMaxBytes
        : null;
    const diffContent = diffTruncated
      ? `${filteredDiff}${filteredDiff && !filteredDiff.endsWith('\n') ? '\n' : ''}[OVSR: git diff 已截断，采集输出超出 ${diffMaxBytes ?? 'maxDiffBytes'} B 上限，末尾内容可能缺失]\n`
      : filteredDiff;

    const diffPath = normalizeWinPath(path.join(artifactDir, 'diff.patch'));
    const filesPath = normalizeWinPath(path.join(artifactDir, 'files.json'));
    await fs.promises.writeFile(diffPath, diffContent, 'utf8');
    await fs.promises.writeFile(
      filesPath,
      `${JSON.stringify({
        changed,
        added,
        deleted,
        outOfScope,
        addedFiles,
        ...(diffTruncated ? { diffTruncated: true, ...(diffMaxBytes !== null ? { diffMaxBytes } : {}) } : {}),
        ...(hasScope ? { scope: effectiveScope } : {}),
        ...(scopeGaps.length > 0 ? { scopeGaps } : {}),
      }, null, 2)}\n`,
      'utf8',
    );

    let reportPath = null;
    let reportBytes = 0;
    const trimmedReport = String(reportText || '').replace(/\0/g, '').trim();
    if (trimmedReport) {
      reportPath = normalizeWinPath(path.join(artifactDir, 'report.md'));
      await fs.promises.writeFile(reportPath, trimmedReport, 'utf8');
      reportBytes = Buffer.byteLength(trimmedReport, 'utf8');
    }

    const beforeEvidences = await freezeBeforeImages(artifactDir, beforeImages);

    const autoAfter = new Set();
    for (const rel of [...added, ...changed]) {
      if (typeof rel === 'string' && IMAGE_EXT_RE.test(rel)) {
        const norm = normalizeGitStatusRelPath(rel);
        if (norm) autoAfter.add(norm);
      }
    }

    const afterEvidences = [];
    if (realWt) {
      let idx = 0;
      for (const rel of autoAfter) {
        if (idx >= 4) break;
        const candPath = normalizeWinPath(path.join(realWt, ...rel.split('/')));
        const res = readBoundedFileSync({
          targetPath: candPath,
          maxBytes: MAX_EVIDENCE_IMAGE_BYTES,
        });
        if (!res.ok || res.fileSize > MAX_EVIDENCE_IMAGE_BYTES) continue;
        idx += 1;
        const baseName = path.basename(candPath).replace(/[^a-zA-Z0-9._-]/g, '_') || `image-${idx}`;
        const frozenPath = normalizeWinPath(path.join(artifactDir, `after-${idx}-${baseName}`));
        await fs.promises.writeFile(frozenPath, res.buffer);
        afterEvidences.push({
          id: `after-${idx}-${runId}`,
          kind: 'after',
          label: `新增或修改的图片（${rel}）`.slice(0, 120),
          locator: frozenPath,
        });
      }
    }

    return {
      artifactDir,
      diffPath,
      filesPath,
      reportPath,
      reportBytes,
      addedFiles,
      beforeEvidences,
      afterEvidences,
      ...(diffTruncated ? { diffTruncated: true, ...(diffMaxBytes !== null ? { diffMaxBytes } : {}) } : {}),
    };
  }

  function cleanupIsolatedGeminiDir(isolatedGeminiDir) {
    if (typeof isolatedGeminiDir !== 'string' || isolatedGeminiDir.trim().length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '拒绝清理空隔离目录。');
    }
    let normDir;
    try {
      normDir = normalizeWinPath(isolatedGeminiDir);
    } catch {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '拒绝清理非法隔离目录。');
    }
    const name = path.win32.basename(normDir);
    const baseCheck = resolveRealLocalDir(resolvedBaseDir);
    const parentLower = path.win32.dirname(normDir).toLowerCase();
    const isDirectChild =
      parentLower === resolvedBaseDir.toLowerCase() ||
      (baseCheck.ok && parentLower === baseCheck.path.toLowerCase());
    if (!isDirectChild || !name.startsWith('gemini-') || name.length <= 'gemini-'.length) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '仅允许清理隔离基目录下的 gemini-* 直接子目录。');
    }
    if (!baseCheck.ok) {
      if (baseCheck.reason === 'missing') return;
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `隔离基目录异常（${baseCheck.reason}），拒绝清理。`);
    }
    const canonicalTarget = getCanonicalBaseChild(baseCheck.path, normDir);
    const dirCheck = resolveRealLocalDir(normDir);
    if (!dirCheck.ok) {
      if (dirCheck.reason === 'missing') return;
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `目标隔离目录不可用（${dirCheck.reason}），拒绝清理：${normDir}`,
      );
    }
    assertResolvedChildMatchesExpected(dirCheck.path, canonicalTarget, '目标隔离目录', {
      requireExisting: false,
      action: '清理',
    });
    fs.rmSync(dirCheck.path, { recursive: true, force: true });
  }

  /**
   * 由 caseId + memberId 确定性推导 v4 成员持久会话目录（gemini-case-<caseId>-<memberId>）。
   */
  function getExpectedMemberSessionDir(caseId, memberId) {
    assertRunId(caseId);
    assertRunId(memberId);
    if (caseId === '..' || caseId === '.' || memberId === '..' || memberId === '.') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'caseId/memberId 不能为 . 或 ..。');
    }
    return normalizeWinPath(path.join(resolvedBaseDir, `gemini-case-${caseId}-${memberId}`));
  }

  /**
   * 为 Case 成员创建或校验持久会话隔离目录（gemini-case-<caseId>-<memberId>）。
   * requireExisting=true 时目录缺失或归属不匹配抛 code='resume_failed'，绝不静默重建空目录。
   */
  function ensureMemberSessionDir(caseId, memberId, opts = {}) {
    return ensurePersistentGeminiDir(getExpectedMemberSessionDir(caseId, memberId), '成员持久会话目录', opts);
  }

  /**
   * 精确按 caseId + memberId 清理成员持久会话目录（拒绝路径不匹配的记录）。
   */
  function cleanupMemberSessionDir(caseId, memberId, storedDir = null) {
    cleanupPersistentGeminiDir(getExpectedMemberSessionDir(caseId, memberId), '成员持久会话目录', storedDir);
  }

  /**
   * 原树重挂既有工作树（严禁调用 git worktree add、严禁重置或清理已有未提交改动）：
   * - 校验既有目录存在；
   * - 校验 `.git` 反向链接（linked worktree 验证 `.git` -> adminDir -> `commondir`/`gitdir` 双向回指；主检出验证与 expectedCheckoutRoot 一致）；
   * - 校验 `cwdRel` 子目录存在且不越出工作树边界。
   */
  async function attachExistingWorktree({
    worktreePath,
    expectedCheckoutRoot = null,
    cwdRel = '',
    baselineCommit = null,
    scope = [],
    gitExe = null,
  } = {}) {
    const wtCheck = resolveRealLocalDir(worktreePath);
    if (!wtCheck.ok) {
      throw failWorktreePrepare(`[worktrees] 原树重挂失败：目标工作树目录不可用（${wtCheck.reason}）：${wtCheck.message}`);
    }
    const realWt = wtCheck.path;

    let cleanCwdRel = '';
    if (typeof cwdRel === 'string' && cwdRel.trim()) {
      try {
        cleanCwdRel = normalizeRelPath(cwdRel.trim(), 'cwdRel');
      } catch (relErr) {
        throw failWorktreePrepare(`[worktrees] 原树重挂失败：非法 cwdRel（${relErr?.message || cwdRel}）`);
      }
    }
    const normalizedScope = Array.isArray(scope)
      ? scope.map((s) => toCheckoutRelPath(normalizeRelPath(s, 'scope'), cleanCwdRel))
      : [];

    let validBaselineCommit = null;
    if (baselineCommit !== null && baselineCommit !== undefined && String(baselineCommit).trim() !== '') {
      const trimmedCommit = String(baselineCommit).trim();
      if (/[\x00-\x1f\x7f\s]/.test(trimmedCommit) || trimmedCommit.startsWith('-')) {
        throw failWorktreePrepare('[worktrees] 原树重挂失败：baselineCommit 格式非法。');
      }
      validBaselineCommit = trimmedCommit;
    }

    let realExpectedRoot = null;
    let expectedCommonInfo = null;
    if (expectedCheckoutRoot !== null && expectedCheckoutRoot !== undefined && String(expectedCheckoutRoot).trim() !== '') {
      const expCheck = resolveRealLocalDir(expectedCheckoutRoot);
      if (!expCheck.ok) {
        throw failWorktreePrepare(`[worktrees] 原树重挂失败：expectedCheckoutRoot 不可用（${expCheck.reason}）`);
      }
      realExpectedRoot = expCheck.path;
      expectedCommonInfo = await inspectRepoCommonDir(realExpectedRoot, { gitExe });
      if (!expectedCommonInfo.ok) {
        throw failWorktreePrepare(`[worktrees] 原树重挂失败：expectedCheckoutRoot 非有效 Git 仓库（${expectedCommonInfo.reason}）`);
      }
    }

    const dotGitPath = normalizeWinPath(path.win32.join(realWt, '.git'));
    let dotGitStat;
    try {
      dotGitStat = fs.statSync(dotGitPath);
    } catch {
      throw failWorktreePrepare(`[worktrees] 原树重挂失败：工作树缺少 .git 标识：${realWt}`);
    }

    let kind = 'direct';
    let repoKey = expectedCommonInfo?.gitCommonDir ? computeRepoKey(expectedCommonInfo.gitCommonDir) : null;
    if (dotGitStat.isFile()) {
      kind = 'worktree';
      const links = inspectWorktreeMetadataLinks({
        worktreePath: realWt,
        commonDir: expectedCommonInfo?.gitCommonDir ?? null,
        commonIdentity: expectedCommonInfo?.commonIdentity ?? null,
      });
      if (!links.ok) {
        throw failWorktreePrepare(`[worktrees] 原树重挂失败：.git 反向链接核验未通过（${links.reason}）`);
      }
      if (!repoKey && links.commonDir) {
        repoKey = computeRepoKey(links.commonDir);
      }
    } else if (dotGitStat.isDirectory()) {
      kind = 'direct';
      if (realExpectedRoot && foldPathForCompare(realWt) !== foldPathForCompare(realExpectedRoot)) {
        throw failWorktreePrepare(
          `[worktrees] 原树重挂失败：主检出路径与 expectedCheckoutRoot 不一致（${realWt} !== ${realExpectedRoot}）。`,
        );
      }
      if (!repoKey) {
        const dotGitCheck = resolveDirWithIdentity(dotGitPath);
        if (dotGitCheck.ok) repoKey = computeRepoKey(dotGitCheck.path);
      }
    } else {
      throw failWorktreePrepare('[worktrees] 原树重挂失败：.git 既非文件也非目录。');
    }

    const worktreeCwd = cleanCwdRel
      ? normalizeWinPath(path.win32.join(realWt, ...cleanCwdRel.split('/')))
      : realWt;
    if (cleanCwdRel && !isInsideRootWin(worktreeCwd, realWt)) {
      throw failWorktreePrepare(`[worktrees] 原树重挂失败：cwdRel 越出工作树边界（${cleanCwdRel}）。`);
    }
    if (cleanCwdRel) {
      let subSt;
      try {
        subSt = fs.statSync(worktreeCwd);
      } catch {
        throw failWorktreePrepare(`[worktrees] 原树重挂失败：工作树缺少目标子目录 ${cleanCwdRel}。`);
      }
      if (!subSt.isDirectory()) {
        throw failWorktreePrepare(`[worktrees] 原树重挂失败：目标子路径 ${cleanCwdRel} 不是目录。`);
      }
    }

    return {
      attached: true,
      kind,
      worktreePath: realWt,
      worktreeCwd,
      cwdRel: cleanCwdRel,
      checkoutRoot: realExpectedRoot || realWt,
      repoKey,
      scope: normalizedScope,
      dirtyScopedFiles: [],
      baseline: {
        projectRoot: realExpectedRoot || realWt,
        cwd: worktreeCwd,
        cwdRel: cleanCwdRel,
        commitRef: validBaselineCommit,
        worktreePath: realWt,
        worktreeCwd,
      },
    };
  }

  return {
    getBaseTempDir: () => resolvedBaseDir,
    createIsolatedGeminiDir,
    getExpectedMemberSessionDir,
    ensureMemberSessionDir,
    cleanupMemberSessionDir,
    inspectGitStatus,
    inspectRepoCommonDir,
    attachExistingWorktree,
    prepareWorktree,
    inspectChanges,
    freezeArtifacts,
    freezeReport,
    cleanupIsolatedGeminiDir,
  };
}
