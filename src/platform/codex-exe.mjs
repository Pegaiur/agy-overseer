// Codex 可执行文件无状态常规探测模块（平台层）：复用 discovery.mjs，兼容 Scoop/Winget/WindowsApps/symlink/8.3 短名与 windows-arm64。
import { execFile as defaultExecFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildPackageManagerCandidates,
  buildPathCandidates,
  isRunnableCandidateAsync,
  readEnvValueCaseInsensitive,
  resolveLocalAppDataDir,
  resolveUserProfileDir,
  resolveWinSystemRoot,
} from './discovery.mjs';

const DEFAULT_TOTAL_TIMEOUT_MS = 3_500;

function createBudget(totalTimeoutMs, clock) {
  const safeBudget = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? Math.floor(totalTimeoutMs)
    : DEFAULT_TOTAL_TIMEOUT_MS;
  const deadline = clock() + safeBudget;
  return {
    deadline,
    exhausted() {
      return Math.floor(deadline - clock()) <= 0;
    },
  };
}

function makeTimeoutResult() {
  return { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' };
}

function withAsyncBudget(fn, deadline, clock) {
  const remaining = Math.floor(deadline - clock());
  if (remaining <= 0) {
    return Promise.resolve({ timedOut: true, value: undefined, error: null });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      finish({ timedOut: true, value: undefined, error: null });
    }, Math.max(1, remaining));
    Promise.resolve()
      .then(fn)
      .then(
        (value) => finish({ timedOut: false, value, error: null }),
        (error) => finish({ timedOut: false, value: undefined, error }),
      );
  });
}

async function isPresentRegularFileAsync(filePath, { fsPromises, deadline, clock }) {
  if (!fsPromises || typeof fsPromises.stat !== 'function') {
    return { present: false, timedOut: false };
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { present: false, timedOut: false };
  }
  const res = await withAsyncBudget(() => fsPromises.stat(filePath.trim()), deadline, clock);
  if (res.timedOut) return { present: false, timedOut: true };
  if (res.error) return { present: false, timedOut: false };
  return { present: Boolean(res.value?.isFile?.()), timedOut: false };
}

async function checkRunnableCandidateBounded(filePath, { fsImpl, platform, deadline, clock }) {
  if (clock() >= deadline) {
    return { ok: false, timedOut: true };
  }
  const res = await withAsyncBudget(
    () => isRunnableCandidateAsync(filePath, { fsImpl, platform }),
    deadline,
    clock,
  );
  if (res.timedOut) return { ok: false, timedOut: true };
  return { ok: Boolean(!res.error && res.value), timedOut: false };
}

function buildStaticCandidates({ env, localAppData, platform }) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const staticList = [];
  if (localAppData) {
    staticList.push(
      pathJoin(localAppData, 'Programs', 'Codex', 'Codex.exe'),
      pathJoin(localAppData, 'Programs', 'OpenAI', 'Codex', 'codex.exe'),
      pathJoin(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe'),
    );
  }
  staticList.push(...buildPackageManagerCandidates(['codex'], { env, platform }));
  return staticList;
}

function buildExtensionRoots({ userProfile, platform }) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  if (!userProfile) return [];
  return [
    pathJoin(userProfile, '.vscode', 'extensions'),
    pathJoin(userProfile, '.antigravity', 'extensions'),
  ];
}

function getWindowsArchSubdirs(arch = process.arch) {
  return arch === 'arm64'
    ? ['windows-arm64', 'windows-x86_64']
    : ['windows-x86_64', 'windows-arm64'];
}

function parseRegPackageKeys(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((line) => {
      const keyPath = line.trim();
      const m = keyPath.match(/OpenAI\.Codex_(\d+)\.(\d+)\.(\d+)\.(\d+)_/i);
      return m ? { keyPath, ver: m.slice(1).join('.') } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.ver.localeCompare(a.ver, undefined, { numeric: true }));
}

function sanitizeProbeErrorCode(err) {
  const raw = typeof err?.code === 'string' ? err.code : '';
  return /^[A-Z][A-Z0-9_]{1,31}$/.test(raw) ? raw : 'PROBE_ERROR';
}

function isTimeoutError(err) {
  return err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM' || err?.killed === true;
}

function isMissingDirError(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

function runBoundedCommandAsync(file, args, { cwd, env, execFileFn, deadline, clock }) {
  const remaining = Math.floor(deadline - clock());
  if (remaining <= 0) {
    return Promise.resolve({ status: null, stdout: '', timedOut: true, errorCode: 'ETIMEDOUT' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try { child?.kill?.('SIGTERM'); } catch {}
      finish({ status: null, stdout: '', timedOut: true, errorCode: 'ETIMEDOUT' });
    }, Math.max(1, remaining));
    try {
      child = execFileFn(
        file,
        args,
        {
          cwd,
          ...(env ? { env } : {}),
          encoding: 'utf8',
          windowsHide: true,
          timeout: Math.max(1, remaining),
        },
        (err, stdout) => {
          if (!err) {
            finish({
              status: 0,
              stdout: Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? ''),
              timedOut: false,
              errorCode: null,
            });
            return;
          }
          if (isTimeoutError(err) || clock() >= deadline) {
            finish({ status: null, stdout: '', timedOut: true, errorCode: 'ETIMEDOUT' });
            return;
          }
          const numericCode = typeof err?.status === 'number'
            ? err.status
            : typeof err?.code === 'number'
              ? err.code
              : null;
          if (numericCode !== null) {
            finish({
              status: numericCode,
              stdout: Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? ''),
              timedOut: false,
              errorCode: null,
            });
            return;
          }
          finish({
            status: null,
            stdout: '',
            timedOut: false,
            errorCode: sanitizeProbeErrorCode(err),
          });
        },
      );
    } catch (err) {
      if (isTimeoutError(err) || clock() >= deadline) {
        finish({ status: null, stdout: '', timedOut: true, errorCode: 'ETIMEDOUT' });
        return;
      }
      finish({
        status: null,
        stdout: '',
        timedOut: false,
        errorCode: sanitizeProbeErrorCode(err),
      });
    }
  });
}

async function firstValidCandidateAsync(candidates, { fsImpl, platform, budget, clock }) {
  const seen = new Set();
  for (const rawCand of candidates) {
    if (typeof rawCand !== 'string' || !rawCand.trim()) continue;
    const cand = rawCand.trim();
    const key = platform === 'win32' ? cand.toLowerCase() : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    const check = await checkRunnableCandidateBounded(cand, {
      fsImpl,
      platform,
      deadline: budget.deadline,
      clock,
    });
    if (check.timedOut || budget.exhausted()) {
      return { exe: null, timedOut: true };
    }
    if (check.ok) {
      return { exe: cand, timedOut: false };
    }
  }
  return { exe: null, timedOut: false };
}

/**
 * 异步探测本机 codex 可执行文件（含 Scoop/Winget/WindowsApps/symlink/8.3 短名/windows-arm64/.cmd/.bat 与不确定态诊断）。
 */
export async function probeCodexExe({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  fsImpl = fs,
  execFile = defaultExecFile,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  clock = () => Date.now(),
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const fsPromises = fsImpl?.promises ?? null;
  const budget = createBudget(totalTimeoutMs, clock);
  if (budget.exhausted()) {
    return makeTimeoutResult();
  }

  const envExe = readEnvValueCaseInsensitive(safeEnv, 'CODEX_EXE');
  if (envExe) {
    const envCheck = await checkRunnableCandidateBounded(envExe, {
      fsImpl,
      platform,
      deadline: budget.deadline,
      clock,
    });
    if (envCheck.timedOut || budget.exhausted()) {
      return makeTimeoutResult();
    }
    if (envCheck.ok) {
      return { exe: envExe, indeterminate: false, timedOut: false, error: null };
    }
  }

  let indeterminate = false;
  let error = null;

  const userProfile = resolveUserProfileDir(safeEnv, { fallbackToHomedir: safeEnv === process.env });
  const localAppData = resolveLocalAppDataDir(safeEnv, {
    platform,
    fallbackToHomedir: safeEnv === process.env,
  });
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const candidates = buildStaticCandidates({ env: safeEnv, localAppData, platform });
  const archSubdirs = getWindowsArchSubdirs(arch);
  const winSys = platform === 'win32'
    ? {
        sysRoot: resolveWinSystemRoot(safeEnv),
        sysToolEnv: { ...safeEnv, NoDefaultCurrentDirectoryInExePath: '1' },
      }
    : null;

  if (fsPromises && typeof fsPromises.readdir === 'function') {
    for (const extRoot of buildExtensionRoots({ userProfile, platform })) {
      const readRes = await withAsyncBudget(() => fsPromises.readdir(extRoot), budget.deadline, clock);
      if (readRes.timedOut || budget.exhausted()) {
        return makeTimeoutResult();
      }
      if (readRes.error) {
        if (isTimeoutError(readRes.error)) {
          return makeTimeoutResult();
        }
        if (!isMissingDirError(readRes.error)) {
          indeterminate = true;
          if (!error) error = sanitizeProbeErrorCode(readRes.error);
        }
        continue;
      }
      const entries = Array.isArray(readRes.value) ? readRes.value : [];
      for (const entry of entries) {
        if (typeof entry === 'string' && entry.startsWith('openai.chatgpt-')) {
          for (const archDir of archSubdirs) {
            candidates.push(pathJoin(extRoot, entry, 'bin', archDir, 'codex.exe'));
          }
        }
      }
    }
  }

  if (winSys) {
    const regExe = path.win32.join(winSys.sysRoot, 'System32', 'reg.exe');
    const regStat = await isPresentRegularFileAsync(regExe, {
      fsPromises,
      deadline: budget.deadline,
      clock,
    });
    if (regStat.timedOut || budget.exhausted()) {
      return makeTimeoutResult();
    }
    if (regStat.present) {
      const pkgKey =
        'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
      const listRes = await runBoundedCommandAsync(regExe, ['query', pkgKey, '/f', 'OpenAI.Codex_', '/k'], {
        cwd: winSys.sysRoot,
        env: winSys.sysToolEnv,
        execFileFn: execFile,
        deadline: budget.deadline,
        clock,
      });
      if (listRes.timedOut || budget.exhausted()) {
        return makeTimeoutResult();
      }
      if (listRes.errorCode) {
        indeterminate = true;
        if (!error) error = listRes.errorCode;
      } else if (listRes.status === 0 && listRes.stdout) {
        for (const pkg of parseRegPackageKeys(listRes.stdout)) {
          const valRes = await runBoundedCommandAsync(regExe, ['query', pkg.keyPath, '/v', 'PackageRootFolder'], {
            cwd: winSys.sysRoot,
            env: winSys.sysToolEnv,
            execFileFn: execFile,
            deadline: budget.deadline,
            clock,
          });
          if (valRes.timedOut || budget.exhausted()) {
            return makeTimeoutResult();
          }
          if (valRes.errorCode) {
            indeterminate = true;
            if (!error) error = valRes.errorCode;
            break;
          }
          const pm = valRes.stdout.match(/PackageRootFolder\s+REG_SZ\s+(.+)/i);
          if (pm) {
            const regFound = await firstValidCandidateAsync(
              [path.win32.join(pm[1].trim(), 'app', 'resources', 'codex.exe')],
              { fsImpl, platform, budget, clock },
            );
            if (regFound.timedOut || budget.exhausted()) {
              return makeTimeoutResult();
            }
            if (regFound.exe) {
              return { exe: regFound.exe, indeterminate: false, timedOut: false, error: null };
            }
          }
        }
      }
    }
  }

  // 直接扫描 PATH/PATHEXT（无需先派生 where.exe）
  candidates.push(...buildPathCandidates(['codex'], { env: safeEnv, platform }));

  const candFound = await firstValidCandidateAsync(candidates, { fsImpl, platform, budget, clock });
  if (candFound.timedOut || budget.exhausted()) {
    return makeTimeoutResult();
  }
  if (candFound.exe) {
    return { exe: candFound.exe, indeterminate: false, timedOut: false, error: null };
  }

  if (winSys) {
    const whereExe = path.win32.join(winSys.sysRoot, 'System32', 'where.exe');
    const whereStat = await isPresentRegularFileAsync(whereExe, {
      fsPromises,
      deadline: budget.deadline,
      clock,
    });
    if (whereStat.timedOut || budget.exhausted()) {
      return makeTimeoutResult();
    }
    if (whereStat.present) {
      const whereRes = await runBoundedCommandAsync(whereExe, ['codex'], {
        cwd: winSys.sysRoot,
        env: winSys.sysToolEnv,
        execFileFn: execFile,
        deadline: budget.deadline,
        clock,
      });
      if (whereRes.timedOut || budget.exhausted()) {
        return makeTimeoutResult();
      }
      if (whereRes.errorCode) {
        indeterminate = true;
        if (!error) error = whereRes.errorCode;
      } else if (whereRes.status === 0 && whereRes.stdout) {
        const lines = whereRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const whereFound = await firstValidCandidateAsync(lines, { fsImpl, platform, budget, clock });
        if (whereFound.timedOut || budget.exhausted()) {
          return makeTimeoutResult();
        }
        if (whereFound.exe) {
          return { exe: whereFound.exe, indeterminate: false, timedOut: false, error: null };
        }
      }
    }
  }

  return { exe: null, indeterminate, timedOut: false, error };
}

/** 异步查找本机 codex 可执行文件（找不到返回 null，零模块级缓存）。 */
export async function findCodexExe(opts = {}) {
  return (await probeCodexExe(opts)).exe;
}

/** 异步解析本机 codex 可执行文件（找不到抛带 CODEX_UNAVAILABLE 错误码的异常）。 */
export async function resolveCodexExe(opts = {}) {
  const res = await probeCodexExe(opts);
  if (res.exe) return res.exe;
  const err = new Error('[codex-gpt] 未能定位本机 codex 可执行文件，可通过环境变量 CODEX_EXE 指定路径。');
  err.code = 'CODEX_UNAVAILABLE';
  throw err;
}
