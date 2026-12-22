// Codex 可执行文件无状态常规探测模块（平台层）：复用 discovery.mjs，兼容 CODEX_CLI_PATH/Desktop bin/Scoop/Winget/App Execution Alias/symlink/8.3 短名与 windows-arm64，并避开受保护 MSIX WindowsApps 包路径。
import { execFile as defaultExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNetworkPath } from '../shared/paths.mjs';
import {
  buildPackageManagerCandidates,
  buildPathCandidates,
  isProtectedWindowsAppsPath,
  isRunnableCandidateAsync,
  readEnvValueCaseInsensitive,
  resolveLocalAppDataDir,
  resolveUserProfileDir,
  resolveWinSystemRoot,
} from './discovery.mjs';
import {
  callBoundedFsOp,
  createProbeBudget,
  isTimeoutError,
  runBoundedExecFileAsync,
  sanitizeProbeErrorCode,
} from './probe-budget.mjs';

const DEFAULT_TOTAL_TIMEOUT_MS = 3_500;
const MAX_CONFIG_TOML_BYTES = 256 * 1024;

function makeTimeoutResult() {
  return { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' };
}

function makeAbortedResult() {
  return { exe: null, indeterminate: true, timedOut: false, error: 'ABORTED' };
}

function makeStopResult(stop) {
  return stop?.timedOut ? makeTimeoutResult() : makeAbortedResult();
}

function resolveFsStop(res, budget, error = null) {
  if (res?.timedOut || res?.aborted) {
    const timedOut = Boolean(res.timedOut) || budget.exhausted();
    return { timedOut, aborted: !timedOut };
  }
  if (error && isTimeoutError(error)) {
    return { timedOut: true, aborted: false };
  }
  const budgetStop = budget.stopReason();
  if (budgetStop) return budgetStop;
  if (error?.code === 'ABORT_ERR') {
    return { timedOut: false, aborted: true };
  }
  return null;
}

async function isPresentRegularFileAsync(filePath, { fsPromises, budget }) {
  if (!fsPromises || typeof fsPromises.stat !== 'function') {
    return { present: false, timedOut: false, aborted: false };
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { present: false, timedOut: false, aborted: false };
  }
  const res = await callBoundedFsOp(() => fsPromises.stat(filePath.trim()), {
    deadline: budget.deadline,
    clock: budget.clock,
    signal: budget.signal,
  });
  const stop = resolveFsStop(res, budget, res.error);
  if (stop) return { present: false, timedOut: stop.timedOut, aborted: stop.aborted };
  if (res.error) return { present: false, timedOut: false, aborted: false };
  return { present: Boolean(res.value?.isFile?.()), timedOut: false, aborted: false };
}

async function checkRunnableCandidateBounded(filePath, { fsImpl, platform, budget }) {
  const initialStop = budget.stopReason();
  if (initialStop) {
    return { ok: false, timedOut: initialStop.timedOut, aborted: initialStop.aborted };
  }
  let stopInfo = null;
  const ok = await isRunnableCandidateAsync(filePath, {
    fsImpl,
    platform,
    deadline: budget.deadline,
    clock: budget.clock,
    signal: budget.signal,
    onTimeout: (info) => { stopInfo = info; },
  });
  if (stopInfo) {
    return { ok: false, timedOut: Boolean(stopInfo.timedOut), aborted: Boolean(stopInfo.aborted) };
  }
  const postStop = budget.stopReason();
  if (postStop) {
    return { ok: false, timedOut: postStop.timedOut, aborted: postStop.aborted };
  }
  return { ok: Boolean(ok), timedOut: false, aborted: false };
}

function buildStaticCandidates({ env, localAppData, platform }) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const staticList = [];
  if (localAppData) {
    staticList.push(
      pathJoin(localAppData, 'Programs', 'Codex', 'Codex.exe'),
      pathJoin(localAppData, 'Programs', 'OpenAI', 'Codex', 'codex.exe'),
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

function isMissingDirError(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

function resolveCodexHomeDir(env, { userProfile, platform }) {
  const explicit = readEnvValueCaseInsensitive(env, 'CODEX_HOME');
  if (explicit) return explicit;
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  if (userProfile) return pathJoin(userProfile, '.codex');
  const home = readEnvValueCaseInsensitive(env, 'HOME') || (env === process.env ? os.homedir() : '');
  return home ? pathJoin(home, '.codex') : '';
}

function isAbsoluteLocalPath(filePath, platform) {
  if (typeof filePath !== 'string' || filePath.includes('\0')) return false;
  const trimmed = filePath.trim();
  if (!trimmed || isNetworkPath(filePath) || isNetworkPath(trimmed)) return false;
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.slice(2).includes(':');
  }
  return path.posix.isAbsolute(trimmed);
}

function parseTomlSingleLineString(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return null;
  // 拒绝多行字符串 '''...''' / """..."""
  if (trimmed.length >= 3 && trimmed[1] === quote && trimmed[2] === quote) return null;

  let value = '';
  let closeIdx = -1;
  if (quote === "'") {
    closeIdx = trimmed.indexOf("'", 1);
    if (closeIdx < 0) return null;
    value = trimmed.slice(1, closeIdx);
  } else {
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '"') {
        closeIdx = i;
        break;
      }
      if (ch !== '\\') {
        value += ch;
        continue;
      }
      if (i + 1 >= trimmed.length) return null;
      const esc = trimmed[i + 1];
      i += 1;
      if (esc === '\\' || esc === '"') {
        value += esc;
      } else if (esc === 'b') {
        value += '\b';
      } else if (esc === 'f') {
        value += '\f';
      } else if (esc === 'n') {
        value += '\n';
      } else if (esc === 'r') {
        value += '\r';
      } else if (esc === 't') {
        value += '\t';
      } else if (esc === 'u' || esc === 'U') {
        const hexLen = esc === 'u' ? 4 : 8;
        const hex = trimmed.slice(i + 1, i + 1 + hexLen);
        if (hex.length !== hexLen || !/^[0-9a-fA-F]+$/.test(hex)) return null;
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
        value += String.fromCodePoint(codePoint);
        i += hexLen;
      } else {
        return null;
      }
    }
    if (closeIdx < 0) return null;
  }

  const trailing = trimmed.slice(closeIdx + 1).trim();
  if (trailing.length > 0 && !trailing.startsWith('#')) return null;
  if (!value.trim() || /[\r\n\0]/.test(value)) return null;
  return value.trim();
}

function findClosingTripleQuote(text, startIdx, quote) {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (quote === '"' && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      let count = 1;
      while (i + count < text.length && text[i + count] === quote) {
        count += 1;
      }
      if (count >= 3) {
        return i + count;
      }
      i += count;
      continue;
    }
    i += 1;
  }
  return -1;
}

function skipTomlHorizontalWs(text, idx) {
  let i = idx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i;
}

function skipTomlLine(text, idx) {
  let i = idx;
  while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
  if (i < text.length && text[i] === '\r') i += 1;
  if (i < text.length && text[i] === '\n') i += 1;
  return i;
}

function parseTomlTopLevelAssignment(line, targetKeyLower) {
  let i = skipTomlHorizontalWs(line, 0);
  if (i >= line.length) return null;
  let key = '';
  const ch = line[i];
  if (ch === "'") {
    const closeIdx = line.indexOf("'", i + 1);
    if (closeIdx < 0) return null;
    key = line.slice(i + 1, closeIdx);
    i = closeIdx + 1;
  } else if (ch === '"') {
    let closed = false;
    i += 1;
    while (i < line.length) {
      const sc = line[i];
      if (sc === '"') {
        i += 1;
        closed = true;
        break;
      }
      if (sc !== '\\') {
        key += sc;
        i += 1;
        continue;
      }
      if (i + 1 >= line.length) return null;
      const esc = line[i + 1];
      i += 2;
      if (esc === '\\' || esc === '"') {
        key += esc;
      } else if (esc === 'u' || esc === 'U') {
        const hexLen = esc === 'u' ? 4 : 8;
        const hex = line.slice(i, i + hexLen);
        if (hex.length !== hexLen || !/^[0-9a-fA-F]+$/.test(hex)) return null;
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
        key += String.fromCodePoint(codePoint);
        i += hexLen;
      } else {
        return null;
      }
    }
    if (!closed) return null;
  } else {
    const start = i;
    while (i < line.length && /[A-Za-z0-9_-]/.test(line[i])) i += 1;
    if (i === start) return null;
    key = line.slice(start, i);
  }
  i = skipTomlHorizontalWs(line, i);
  if (line[i] !== '=' || key.toLowerCase() !== targetKeyLower) return null;
  return line.slice(i + 1);
}

function skipTomlStatement(text, startIdx) {
  let i = startIdx;
  let arrayDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '#') {
      if (arrayDepth === 0) {
        return skipTomlLine(text, i);
      }
      i = skipTomlLine(text, i);
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (arrayDepth === 0) {
        return skipTomlLine(text, i);
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (text[i + 1] === ch && text[i + 2] === ch) {
        const end = findClosingTripleQuote(text, i + 3, ch);
        if (end < 0) return text.length;
        i = end;
        continue;
      }
      i += 1;
      while (i < text.length) {
        const sc = text[i];
        if (ch === '"' && sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === ch) {
          i += 1;
          break;
        }
        if (sc === '\r' || sc === '\n') {
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') {
      arrayDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']' && arrayDepth > 0) {
      arrayDepth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return text.length;
}

function parseCodexCliPathFromConfigToml(content) {
  if (typeof content !== 'string' || !content) return null;
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  let i = 0;
  while (i < text.length) {
    i = skipTomlHorizontalWs(text, i);
    if (i >= text.length) break;
    const ch = text[i];
    if (ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      i = skipTomlLine(text, i);
      continue;
    }
    // 仅读取顶层 CODEX_CLI_PATH，进入任意 [table] 后停止，避免误读嵌套 env
    if (ch === '[') break;

    const lineEnd = text.indexOf('\n', i);
    const crIdx = text.indexOf('\r', i);
    let eol = text.length;
    if (lineEnd >= 0 && lineEnd < eol) eol = lineEnd;
    if (crIdx >= 0 && crIdx < eol) eol = crIdx;
    const line = text.slice(i, eol).trim();
    const rawAssigned = parseTomlTopLevelAssignment(line, 'codex_cli_path');
    if (rawAssigned !== null) {
      return parseTomlSingleLineString(rawAssigned);
    }
    // 完整跳过当前顶层语句（兼容带引号键、"""..."""/'''...''' 多行字符串与跨行数组）
    i = skipTomlStatement(text, i);
  }
  return null;
}

async function readCodexCliPathFromConfigAsync({
  codexHome,
  fsPromises,
  platform,
  budget,
}) {
  if (!codexHome || !isAbsoluteLocalPath(codexHome, platform)) {
    return { path: null, timedOut: false, aborted: false, errorCode: null };
  }
  if (!fsPromises || typeof fsPromises.stat !== 'function' || typeof fsPromises.readFile !== 'function') {
    return { path: null, timedOut: false, aborted: false, errorCode: null };
  }
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const configPath = pathJoin(codexHome, 'config.toml');
  const fsOpts = { deadline: budget.deadline, clock: budget.clock, signal: budget.signal };
  const statRes = await callBoundedFsOp(() => fsPromises.stat(configPath), fsOpts);
  const statStop = resolveFsStop(statRes, budget, statRes.error);
  if (statStop) {
    return { path: null, timedOut: statStop.timedOut, aborted: statStop.aborted, errorCode: null };
  }
  if (statRes.error) {
    if (isMissingDirError(statRes.error)) return { path: null, timedOut: false, aborted: false, errorCode: null };
    return { path: null, timedOut: false, aborted: false, errorCode: sanitizeProbeErrorCode(statRes.error) };
  }
  if (!statRes.value?.isFile?.() || (Number.isFinite(statRes.value.size) && statRes.value.size > MAX_CONFIG_TOML_BYTES)) {
    return { path: null, timedOut: false, aborted: false, errorCode: null };
  }
  const readRes = await callBoundedFsOp(() => fsPromises.readFile(configPath, 'utf8'), fsOpts);
  const readStop = resolveFsStop(readRes, budget, readRes.error);
  if (readStop) {
    return { path: null, timedOut: readStop.timedOut, aborted: readStop.aborted, errorCode: null };
  }
  if (readRes.error) {
    if (isMissingDirError(readRes.error)) return { path: null, timedOut: false, aborted: false, errorCode: null };
    return { path: null, timedOut: false, aborted: false, errorCode: sanitizeProbeErrorCode(readRes.error) };
  }
  const parsed = parseCodexCliPathFromConfigToml(typeof readRes.value === 'string' ? readRes.value : String(readRes.value ?? ''));
  if (!parsed || !isAbsoluteLocalPath(parsed, platform)) {
    return { path: null, timedOut: false, aborted: false, errorCode: null };
  }
  return { path: parsed, timedOut: false, aborted: false, errorCode: null };
}

async function readCodexDesktopBinCandidatesAsync({
  localAppData,
  fsPromises,
  platform,
  budget,
}) {
  if (platform !== 'win32' || !localAppData || !isAbsoluteLocalPath(localAppData, platform)) {
    return { candidates: [], timedOut: false, aborted: false, errorCode: null };
  }
  if (!fsPromises || typeof fsPromises.readdir !== 'function') {
    return { candidates: [], timedOut: false, aborted: false, errorCode: null };
  }
  const codexBinDir = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin');
  const fsOpts = { deadline: budget.deadline, clock: budget.clock, signal: budget.signal };
  const readRes = await callBoundedFsOp(() => fsPromises.readdir(codexBinDir), fsOpts);
  const readStop = resolveFsStop(readRes, budget, readRes.error);
  if (readStop) {
    return { candidates: [], timedOut: readStop.timedOut, aborted: readStop.aborted, errorCode: null };
  }
  if (readRes.error) {
    if (isMissingDirError(readRes.error)) return { candidates: [], timedOut: false, aborted: false, errorCode: null };
    return { candidates: [], timedOut: false, aborted: false, errorCode: sanitizeProbeErrorCode(readRes.error) };
  }
  const entries = Array.isArray(readRes.value) ? readRes.value : [];
  const collected = [];
  for (const rawEntry of entries) {
    const loopStop = budget.stopReason();
    if (loopStop) {
      return { candidates: [], timedOut: loopStop.timedOut, aborted: loopStop.aborted, errorCode: null };
    }
    const name = typeof rawEntry === 'string' ? rawEntry : rawEntry?.name;
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
      continue;
    }
    const cand = name.toLowerCase() === 'codex.exe'
      ? path.win32.join(codexBinDir, name)
      : path.win32.join(codexBinDir, name, 'codex.exe');
    if (typeof fsPromises.stat === 'function') {
      const statRes = await callBoundedFsOp(() => fsPromises.stat(cand), fsOpts);
      const statStop = resolveFsStop(statRes, budget, statRes.error);
      if (statStop) {
        return { candidates: [], timedOut: statStop.timedOut, aborted: statStop.aborted, errorCode: null };
      }
      if (statRes.error) continue;
      if (!statRes.value?.isFile?.()) continue;
      collected.push({
        path: cand,
        mtimeMs: Number.isFinite(statRes.value.mtimeMs) ? statRes.value.mtimeMs : 0,
        name,
      });
    } else {
      collected.push({ path: cand, mtimeMs: 0, name });
    }
  }
  collected.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  return { candidates: collected.map((item) => item.path), timedOut: false, aborted: false, errorCode: null };
}

async function firstValidCandidateAsync(candidates, { fsImpl, platform, budget }) {
  const seen = new Set();
  for (const rawCand of candidates) {
    const loopStop = budget.stopReason();
    if (loopStop) {
      return { exe: null, timedOut: loopStop.timedOut, aborted: loopStop.aborted };
    }
    if (typeof rawCand !== 'string' || !rawCand.trim()) continue;
    const cand = rawCand.trim();
    const key = platform === 'win32' ? cand.toLowerCase() : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    // 跳过受 MSIX ACL 保护的 WindowsApps 包目录（spawn 必报 EPERM），保留用户级 Microsoft\WindowsApps 别名
    if (isProtectedWindowsAppsPath(cand, platform)) continue;
    const check = await checkRunnableCandidateBounded(cand, {
      fsImpl,
      platform,
      budget,
    });
    if (check.timedOut || check.aborted) {
      return { exe: null, timedOut: check.timedOut, aborted: check.aborted };
    }
    const postStop = budget.stopReason();
    if (postStop) {
      return { exe: null, timedOut: postStop.timedOut, aborted: postStop.aborted };
    }
    if (check.ok) {
      return { exe: cand, timedOut: false, aborted: false };
    }
  }
  return { exe: null, timedOut: false, aborted: false };
}

/**
 * 异步探测本机 codex 可执行文件（含 Scoop/Winget/WindowsApps/symlink/8.3 短名/windows-arm64/.cmd/.bat 与不确定态/中止诊断）。
 */
export async function probeCodexExe({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  fsImpl = fs,
  execFile = defaultExecFile,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  signal = null,
  clock = () => Date.now(),
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const fsPromises = fsImpl?.promises ?? null;
  const effectiveTotalTimeoutMs = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? Math.floor(totalTimeoutMs)
    : DEFAULT_TOTAL_TIMEOUT_MS;
  const budget = createProbeBudget({ totalTimeoutMs: effectiveTotalTimeoutMs, signal, clock });
  const initialStop = budget.stopReason();
  if (initialStop) {
    return makeStopResult(initialStop);
  }

  const envExe = readEnvValueCaseInsensitive(safeEnv, 'CODEX_EXE');
  if (envExe) {
    const envFound = await firstValidCandidateAsync([envExe], { fsImpl, platform, budget });
    if (envFound.timedOut || envFound.aborted) {
      return makeStopResult(envFound);
    }
    const stopAfterEnv = budget.stopReason();
    if (stopAfterEnv) return makeStopResult(stopAfterEnv);
    if (envFound.exe) {
      return { exe: envFound.exe, indeterminate: false, timedOut: false, error: null };
    }
  }

  let indeterminate = false;
  let error = null;

  const userProfile = resolveUserProfileDir(safeEnv, { fallbackToHomedir: safeEnv === process.env });
  const localAppData = resolveLocalAppDataDir(safeEnv, {
    platform,
    fallbackToHomedir: safeEnv === process.env,
  });
  const codexHome = resolveCodexHomeDir(safeEnv, { userProfile, platform });
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const candidates = [];
  const archSubdirs = getWindowsArchSubdirs(arch);
  const winSys = platform === 'win32'
    ? {
        sysRoot: resolveWinSystemRoot(safeEnv),
        sysToolEnv: { ...safeEnv, NoDefaultCurrentDirectoryInExePath: '1' },
      }
    : null;

  // 1) ~/.codex/config.toml（或 CODEX_HOME/config.toml）中的 CODEX_CLI_PATH
  const configRes = await readCodexCliPathFromConfigAsync({
    codexHome,
    fsPromises,
    platform,
    budget,
  });
  if (configRes.timedOut || configRes.aborted) {
    return makeStopResult(configRes);
  }
  const stopAfterConfig = budget.stopReason();
  if (stopAfterConfig) return makeStopResult(stopAfterConfig);
  if (configRes.errorCode) {
    indeterminate = true;
    if (!error) error = configRes.errorCode;
  } else if (configRes.path) {
    candidates.push(configRes.path);
  }

  // 2) Codex Desktop 落盘在用户目录下的无 ACL 限制目录：%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe
  const desktopBinRes = await readCodexDesktopBinCandidatesAsync({
    localAppData,
    fsPromises,
    platform,
    budget,
  });
  if (desktopBinRes.timedOut || desktopBinRes.aborted) {
    return makeStopResult(desktopBinRes);
  }
  const stopAfterDesktop = budget.stopReason();
  if (stopAfterDesktop) return makeStopResult(stopAfterDesktop);
  if (desktopBinRes.errorCode) {
    indeterminate = true;
    if (!error) error = desktopBinRes.errorCode;
  } else if (desktopBinRes.candidates.length > 0) {
    candidates.push(...desktopBinRes.candidates);
  }

  // 3) 静态安装位（含 App Execution Alias、Scoop、Winget）
  candidates.push(...buildStaticCandidates({ env: safeEnv, localAppData, platform }));

  // 4) VSCode / Antigravity 扩展目录
  if (fsPromises && typeof fsPromises.readdir === 'function') {
    for (const extRoot of buildExtensionRoots({ userProfile, platform })) {
      const readRes = await callBoundedFsOp(() => fsPromises.readdir(extRoot), {
        deadline: budget.deadline,
        clock: budget.clock,
        signal: budget.signal,
      });
      const readStop = resolveFsStop(readRes, budget, readRes.error);
      if (readStop) {
        return makeStopResult(readStop);
      }
      if (readRes.error) {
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

  // 5) 直接扫描 PATH/PATHEXT（无需先派生 where.exe 或 reg.exe）
  candidates.push(...buildPathCandidates(['codex'], { env: safeEnv, platform }));

  const candFound = await firstValidCandidateAsync(candidates, { fsImpl, platform, budget });
  if (candFound.timedOut || candFound.aborted) {
    return makeStopResult(candFound);
  }
  const stopAfterCands = budget.stopReason();
  if (stopAfterCands) return makeStopResult(stopAfterCands);
  if (candFound.exe) {
    return { exe: candFound.exe, indeterminate: false, timedOut: false, error: null };
  }

  // 6) Windows 回退：查询注册表包目录（已过滤受保护 MSIX WindowsApps 路径，避免抢跑覆盖可用副本或返回必炸 EPERM 路径）
  if (winSys) {
    const regExe = path.win32.join(winSys.sysRoot, 'System32', 'reg.exe');
    const regStat = await isPresentRegularFileAsync(regExe, {
      fsPromises,
      budget,
    });
    if (regStat.timedOut || regStat.aborted) {
      return makeStopResult(regStat);
    }
    const stopBeforeReg = budget.stopReason();
    if (stopBeforeReg) return makeStopResult(stopBeforeReg);
    if (regStat.present) {
      const pkgKey =
        'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
      const listRes = await runBoundedExecFileAsync(regExe, ['query', pkgKey, '/f', 'OpenAI.Codex_', '/k'], {
        cwd: winSys.sysRoot,
        env: winSys.sysToolEnv,
        execFileFn: execFile,
        deadline: budget.deadline,
        clock: budget.clock,
        signal: budget.signal,
      });
      if (listRes.timedOut || listRes.aborted) {
        return makeStopResult(listRes);
      }
      const stopAfterRegList = budget.stopReason();
      if (stopAfterRegList) return makeStopResult(stopAfterRegList);
      if (listRes.errorCode) {
        indeterminate = true;
        if (!error) error = listRes.errorCode;
      } else if (listRes.status === 0 && listRes.stdout) {
        for (const pkg of parseRegPackageKeys(listRes.stdout)) {
          const valRes = await runBoundedExecFileAsync(regExe, ['query', pkg.keyPath, '/v', 'PackageRootFolder'], {
            cwd: winSys.sysRoot,
            env: winSys.sysToolEnv,
            execFileFn: execFile,
            deadline: budget.deadline,
            clock: budget.clock,
            signal: budget.signal,
          });
          if (valRes.timedOut || valRes.aborted) {
            return makeStopResult(valRes);
          }
          const stopAfterRegVal = budget.stopReason();
          if (stopAfterRegVal) return makeStopResult(stopAfterRegVal);
          if (valRes.errorCode) {
            indeterminate = true;
            if (!error) error = valRes.errorCode;
            break;
          }
          const pm = valRes.stdout.match(/PackageRootFolder\s+REG_SZ\s+(.+)/i);
          if (pm) {
            const regFound = await firstValidCandidateAsync(
              [path.win32.join(pm[1].trim(), 'app', 'resources', 'codex.exe')],
              { fsImpl, platform, budget },
            );
            if (regFound.timedOut || regFound.aborted) {
              return makeStopResult(regFound);
            }
            const stopAfterRegFound = budget.stopReason();
            if (stopAfterRegFound) return makeStopResult(stopAfterRegFound);
            if (regFound.exe) {
              return { exe: regFound.exe, indeterminate: false, timedOut: false, error: null };
            }
          }
        }
      }
    }
  }

  // 7) Windows 回退：where.exe（仅共享底层受控执行原语，保留 Codex 对非数字系统错误置 indeterminate 的既有契约）
  if (winSys) {
    const whereExe = path.win32.join(winSys.sysRoot, 'System32', 'where.exe');
    const whereStat = await isPresentRegularFileAsync(whereExe, {
      fsPromises,
      budget,
    });
    if (whereStat.timedOut || whereStat.aborted) {
      return makeStopResult(whereStat);
    }
    const stopBeforeWhere = budget.stopReason();
    if (stopBeforeWhere) return makeStopResult(stopBeforeWhere);
    if (whereStat.present) {
      const whereRes = await runBoundedExecFileAsync(whereExe, ['codex'], {
        cwd: winSys.sysRoot,
        env: winSys.sysToolEnv,
        execFileFn: execFile,
        deadline: budget.deadline,
        clock: budget.clock,
        signal: budget.signal,
      });
      if (whereRes.timedOut || whereRes.aborted) {
        return makeStopResult(whereRes);
      }
      const stopAfterWhere = budget.stopReason();
      if (stopAfterWhere) return makeStopResult(stopAfterWhere);
      if (whereRes.errorCode) {
        indeterminate = true;
        if (!error) error = whereRes.errorCode;
      } else if (whereRes.status === 0 && whereRes.stdout) {
        const lines = whereRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const whereFound = await firstValidCandidateAsync(lines, { fsImpl, platform, budget });
        if (whereFound.timedOut || whereFound.aborted) {
          return makeStopResult(whereFound);
        }
        const stopAfterWhereFound = budget.stopReason();
        if (stopAfterWhereFound) return makeStopResult(stopAfterWhereFound);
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
