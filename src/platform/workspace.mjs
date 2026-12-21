// 平台层物理路径解析与 Git 工作区探测模块（仅依赖 node:* 与 src/shared/）。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isNetworkPath } from '../shared/paths.mjs';
import {
  computeCheckoutKey,
  computeCwdRel,
  computeRepoKey,
  decodeWorkspaceInputPath,
  foldPathForCompare,
} from '../shared/workspace.mjs';
import {
  discoverExecutableSync,
  readEnvValueCaseInsensitive,
  resolveLocalAppDataDir,
  resolveScoopRootDir,
  resolveSpawnSpec,
} from './discovery.mjs';

const DEFAULT_GIT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_GIT_PROBE_CACHE_TTL_MS = 5_000;
const DEFAULT_GIT_PROBE_MAX_BYTES = 64 * 1024;

/**
 * 按常规本地安装位与 PATH/PATHEXT 探测本机 git 可执行文件。
 */
export function resolveGitExecutable({
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = spawnSync,
  platform = process.platform,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const extraCandidates = [];
  if (platform === 'win32') {
    const progFiles = readEnvValueCaseInsensitive(safeEnv, 'PROGRAMFILES') || 'C:\\Program Files';
    const progFilesX86 = readEnvValueCaseInsensitive(safeEnv, 'PROGRAMFILES(X86)') || 'C:\\Program Files (x86)';
    const localAppData = resolveLocalAppDataDir(safeEnv, {
      platform,
      fallbackToHomedir: safeEnv === process.env,
    });
    const scoopRoot = resolveScoopRootDir(safeEnv, { platform });
    extraCandidates.push(
      path.win32.join(progFiles, 'Git', 'cmd', 'git.exe'),
      path.win32.join(progFiles, 'Git', 'bin', 'git.exe'),
      path.win32.join(progFilesX86, 'Git', 'cmd', 'git.exe'),
    );
    if (localAppData) {
      extraCandidates.push(path.win32.join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe'));
    }
    if (scoopRoot) {
      extraCandidates.push(path.win32.join(scoopRoot, 'apps', 'git', 'current', 'cmd', 'git.exe'));
    }
  }
  const found = discoverExecutableSync({
    names: ['git'],
    envVar: 'GIT_EXE',
    extraCandidates,
    env: safeEnv,
    fsImpl,
    spawnSyncFn,
    platform,
  });
  if (found) return found;
  throw new Error('[workspace] 未能定位本机 git 可执行文件，可通过环境变量 GIT_EXE 指定。');
}

function realpathNativeOrFallback(targetPath, fsImpl) {
  if (typeof fsImpl?.realpathSync?.native === 'function') {
    try {
      return fsImpl.realpathSync.native(targetPath);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        return fsImpl.realpathSync(targetPath);
      }
      throw err;
    }
  }
  return fsImpl.realpathSync(targetPath);
}

/**
 * 解析存在目录的真实物理路径（兼容 symlink / Junction / Windows 8.3 短名，不再因 realpath !== norm 拒接）。
 */
export function resolveRealExistingDir(
  rawPath,
  { fsImpl = fs, platform = process.platform } = {},
) {
  const decoded = decodeWorkspaceInputPath(rawPath, { platform });
  if (!decoded.ok) {
    return { ok: false, exists: false, reason: decoded.reason, message: decoded.message, normalized: null };
  }

  let st;
  try {
    st = fsImpl.statSync(decoded.path);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return {
        ok: false,
        exists: false,
        reason: err.code === 'ENOTDIR' ? 'not_directory' : 'missing',
        message: err.code === 'ENOTDIR' ? `目标路径不是目录：${decoded.path}` : `工作区目录不存在：${decoded.path}`,
        normalized: decoded.path,
      };
    }
    return {
      ok: false,
      exists: false,
      reason: 'stat_failed',
      message: `无法访问工作区目录（${err?.code || 'IO'}）：${decoded.path}`,
      normalized: decoded.path,
    };
  }
  if (!st || !st.isDirectory()) {
    return {
      ok: false,
      exists: true,
      reason: 'not_directory',
      message: `工作区路径不是目录：${decoded.path}`,
      normalized: decoded.path,
    };
  }

  let rawReal;
  try {
    rawReal = realpathNativeOrFallback(decoded.path, fsImpl);
  } catch (err) {
    return {
      ok: false,
      exists: true,
      reason: 'realpath_failed',
      message: `无法解析工作区真实路径（${err?.code || 'IO'}）：${decoded.path}`,
      normalized: decoded.path,
    };
  }
  if (isNetworkPath(rawReal)) {
    return {
      ok: false,
      exists: true,
      reason: 'network',
      message: `工作区目录解析到网络共享路径，已拒绝：${decoded.path}`,
      normalized: decoded.path,
    };
  }
  const decodedReal = decodeWorkspaceInputPath(rawReal, { platform });
  if (!decodedReal.ok) {
    return {
      ok: false,
      exists: true,
      reason: decodedReal.reason,
      message: decodedReal.message,
      normalized: decoded.path,
    };
  }
  return {
    ok: true,
    exists: true,
    path: decodedReal.path,
    inputNormalized: decoded.path,
    fromFileUri: decoded.fromFileUri,
  };
}

/**
 * 向上查找最近的 .git 文件或目录所在层，用于 Git 探测异常（gitState: "unknown"）时的互斥锚点。
 */
export function findNearestDotGitAnchor(
  startDir,
  { fsImpl = fs, platform = process.platform } = {},
) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  const pathApi = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(startDir) ? path.win32 : path.posix;
  let cur = startDir;
  for (let depth = 0; depth < 128; depth += 1) {
    const marker = pathApi.join(cur, '.git');
    try {
      fsImpl.lstatSync(marker);
      return cur;
    } catch {}
    const parent = pathApi.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function buildMinimalGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  delete env.ANTIGRAVITY_LS_ADDRESS;
  env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}

function runGitRevParseProcess(gitExe, args, cwd, timeoutMs = DEFAULT_GIT_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    try {
      const safeEnv = buildMinimalGitEnv(process.env);
      const spec = resolveSpawnSpec(gitExe, args, { env: safeEnv });
      child = spawn(spec.exe, spec.args, {
        cwd,
        env: safeEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
    } catch (err) {
      resolve({ ok: false, reason: err?.code === 'ENOENT' ? 'git_unavailable' : 'spawn_error', exitCode: -1, stdout: '', stderr: '' });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let finished = false;
    let abortReason = null;

    const finish = (res) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      abortReason = 'timeout';
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, reason: 'timeout', exitCode: -1, stdout: '', stderr: '' });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      if (abortReason) return;
      outBytes += chunk.length;
      if (outBytes > DEFAULT_GIT_PROBE_MAX_BYTES) {
        abortReason = 'output_truncated';
        try { child.kill('SIGKILL'); } catch {}
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (abortReason) return;
      errBytes += chunk.length;
      if (errBytes > DEFAULT_GIT_PROBE_MAX_BYTES) {
        abortReason = 'output_truncated';
        try { child.kill('SIGKILL'); } catch {}
        return;
      }
      errChunks.push(chunk);
    });
    child.once('error', (err) => {
      finish({ ok: false, reason: err?.code === 'ENOENT' ? 'git_unavailable' : 'spawn_error', exitCode: -1, stdout: '', stderr: '' });
    });
    child.once('close', (exitCode) => {
      if (abortReason) {
        finish({ ok: false, reason: abortReason, exitCode: exitCode ?? -1, stdout: '', stderr: '' });
        return;
      }
      finish({
        ok: true,
        reason: null,
        exitCode: exitCode ?? -1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

function resolveGitReportedPath(rawLine, baseCwd, { fsImpl, platform }) {
  const trimmed = String(rawLine ?? '').trim();
  if (!trimmed) return null;
  const pathApi = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(baseCwd) ? path.win32 : path.posix;
  const candidate = pathApi.isAbsolute(trimmed) ? trimmed : pathApi.resolve(baseCwd, trimmed);
  const realCheck = resolveRealExistingDir(candidate, { fsImpl, platform });
  if (realCheck.ok) return realCheck.path;
  const decoded = decodeWorkspaceInputPath(candidate, { platform });
  return decoded.ok ? decoded.path : null;
}

/**
 * 探测指定工作目录的三层物理坐标与 Git 归属：
 * - 列表展示可传 useCache: true（默认 5s TTL）；
 * - 受理前必须在事务外传 useCache: false 实时确认当前检出。
 */
export async function probeGitWorkspace(
  rawCwd,
  {
    execGit = null,
    resolveExe = resolveGitExecutable,
    fsImpl = fs,
    platform = process.platform,
    timeoutMs = DEFAULT_GIT_PROBE_TIMEOUT_MS,
    useCache = false,
    cache = null,
    cacheTtlMs = DEFAULT_GIT_PROBE_CACHE_TTL_MS,
    now = () => Date.now(),
  } = {},
) {
  const dirCheck = resolveRealExistingDir(rawCwd, { fsImpl, platform });
  if (!dirCheck.ok) {
    return dirCheck;
  }
  const realCwd = dirCheck.path;
  const cacheKey = foldPathForCompare(realCwd, { platform });
  if (useCache && cache instanceof Map) {
    const cached = cache.get(cacheKey);
    if (cached && now() - cached.at < cacheTtlMs) {
      return cached.value;
    }
  }

  const storeCache = (value) => {
    if (cache instanceof Map && cacheTtlMs > 0) {
      cache.set(cacheKey, { at: now(), value });
    }
    return value;
  };

  let gitRes;
  const args = ['--no-optional-locks', '-C', realCwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'];
  if (typeof execGit === 'function') {
    try {
      const raw = await execGit(args, realCwd, { timeoutMs });
      gitRes = {
        ok: true,
        reason: null,
        exitCode: raw?.exitCode ?? -1,
        stdout: typeof raw?.stdout === 'string' ? raw.stdout : '',
        stderr: typeof raw?.stderr === 'string' ? raw.stderr : '',
      };
    } catch (err) {
      gitRes = {
        ok: false,
        reason: err?.code === 'ENOENT' ? 'git_unavailable' : 'git_error',
        exitCode: -1,
        stdout: '',
        stderr: String(err?.message || ''),
      };
    }
  } else {
    let gitExe = null;
    try {
      gitExe = resolveExe();
    } catch {
      gitExe = null;
    }
    if (!gitExe) {
      gitRes = { ok: false, reason: 'git_unavailable', exitCode: -1, stdout: '', stderr: '' };
    } else {
      gitRes = await runGitRevParseProcess(gitExe, args, realCwd, timeoutMs);
    }
  }

  if (gitRes.ok && gitRes.exitCode === 0) {
    const lines = gitRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length >= 2) {
      const realTop = resolveGitReportedPath(lines[0], realCwd, { fsImpl, platform });
      const realCommon = resolveGitReportedPath(lines[1], realCwd, { fsImpl, platform });
      if (realTop && realCommon) {
        const cwdRel = computeCwdRel(realTop, realCwd, { platform });
        if (cwdRel !== null) {
          return storeCache({
            ok: true,
            exists: true,
            cwd: realCwd,
            cwdRel,
            checkoutRoot: realTop,
            checkoutKey: computeCheckoutKey(realTop, { isGit: true, platform }),
            repoKey: computeRepoKey(realCommon, { platform }),
            gitCommonDir: realCommon,
            gitState: 'git',
            gitProbeAnchor: realTop,
            fromFileUri: dirCheck.fromFileUri,
          });
        }
      }
    }
  }

  const stderrText = String(gitRes?.stderr || '');
  const isConfirmedNonGit = gitRes.ok && gitRes.exitCode !== 0 && /not a git repository/i.test(stderrText);
  if (isConfirmedNonGit) {
    return storeCache({
      ok: true,
      exists: true,
      cwd: realCwd,
      cwdRel: '',
      checkoutRoot: realCwd,
      checkoutKey: computeCheckoutKey(realCwd, { isGit: false, platform }),
      repoKey: null,
      gitCommonDir: null,
      gitState: 'none',
      gitProbeAnchor: null,
      fromFileUri: dirCheck.fromFileUri,
    });
  }

  // Git 探测异常（缺失、超时、损坏或输出异常）：标 gitState: "unknown"，记录最近 .git 层锚点以防互斥桶分裂
  const nearestAnchor = findNearestDotGitAnchor(realCwd, { fsImpl, platform });
  let anchorNorm = realCwd;
  if (nearestAnchor) {
    const anchorCheck = resolveRealExistingDir(nearestAnchor, { fsImpl, platform });
    if (anchorCheck.ok) {
      anchorNorm = anchorCheck.path;
    }
  }
  return storeCache({
    ok: true,
    exists: true,
    cwd: realCwd,
    cwdRel: '',
    checkoutRoot: realCwd,
    checkoutKey: computeCheckoutKey(realCwd, { isGit: false, platform }),
    repoKey: null,
    gitCommonDir: null,
    gitState: 'unknown',
    gitProbeAnchor: anchorNorm,
    gitError: gitRes.reason || (gitRes.exitCode !== 0 ? `exit_${gitRes.exitCode}` : 'invalid_output'),
    fromFileUri: dirCheck.fromFileUri,
  });
}

/**
 * 探测当前检出 HEAD 提交（供显式 worktree 受理前校验使用）。
 */
export async function probeGitHead(
  cwd,
  { execGit = null, resolveExe = resolveGitExecutable, timeoutMs = DEFAULT_GIT_PROBE_TIMEOUT_MS } = {},
) {
  const args = ['--no-optional-locks', '-C', cwd, 'rev-parse', '--verify', 'HEAD'];
  let res;
  if (typeof execGit === 'function') {
    try {
      const raw = await execGit(args, cwd, { timeoutMs });
      res = {
        ok: true,
        exitCode: raw?.exitCode ?? -1,
        stdout: typeof raw?.stdout === 'string' ? raw.stdout : '',
        stderr: typeof raw?.stderr === 'string' ? raw.stderr : '',
      };
    } catch (err) {
      return { ok: false, reason: 'git_error', message: `无法探测 HEAD 提交：${err?.message || 'unknown'}` };
    }
  } else {
    let gitExe = null;
    try {
      gitExe = resolveExe();
    } catch (err) {
      return { ok: false, reason: 'git_unavailable', message: err?.message || '未找到 git 可执行文件。' };
    }
    res = await runGitRevParseProcess(gitExe, args, cwd, timeoutMs);
  }
  if (!res.ok) {
    return { ok: false, reason: res.reason || 'git_error', message: `探测 HEAD 提交失败（${res.reason || 'error'}）。` };
  }
  if (res.exitCode !== 0) {
    const detail = String(res.stderr || res.stdout || '').trim();
    return {
      ok: false,
      reason: /not a git repository/i.test(detail) ? 'not_git_repo' : 'no_head',
      message: detail || '当前目录不是有效的 Git 仓库或尚无 HEAD 提交。',
    };
  }
  const commit = res.stdout.trim();
  if (!/^[0-9a-fA-F]{7,64}$/.test(commit)) {
    return { ok: false, reason: 'invalid_head', message: 'rev-parse HEAD 返回了无效提交哈希。' };
  }
  return { ok: true, commit: commit.toLowerCase() };
}
