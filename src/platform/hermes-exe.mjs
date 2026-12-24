// Hermes CLI 探测、逻辑记忆域键、环境变量构造与选项匹配模块（平台层）。
import { execFile as defaultExecFile, spawnSync as defaultSpawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { MEMORY_SCOPES } from '../shared/primitives.mjs';
import {
  discoverExecutableAsync,
  discoverExecutableSync,
  resolveLocalAppDataDir,
  resolveUserProfileDir,
} from './discovery.mjs';
import { buildWorkerEnv, readEnvValueCaseInsensitive } from './fs-security.mjs';

export const HERMES_NOT_FOUND_REASON = 'executable_not_found';
export const HERMES_NOT_INSTALLED_WARNING = 'hermes_not_installed';
export const HERMES_PROBE_FAILED_WARNING = 'hermes_probe_failed';

/**
 * 构造常见包管理器与安装目录下的 hermes 候选路径（绝不读取或复制 ~/.hermes 凭据）。
 */
export function buildHermesExtraCandidates(env = process.env, { platform = process.platform } = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const candidates = [];

  if (platform === 'win32') {
    const localAppData = resolveLocalAppDataDir(safeEnv, {
      platform,
      fallbackToHomedir: safeEnv === process.env,
    });
    const userProfile = resolveUserProfileDir(safeEnv, {
      fallbackToHomedir: safeEnv === process.env,
    });
    const appData = readEnvValueCaseInsensitive(safeEnv, 'APPDATA')
      || (userProfile ? pathJoin(userProfile, 'AppData', 'Roaming') : '');
    if (localAppData) {
      candidates.push(
        pathJoin(localAppData, 'hermes', 'hermes.exe'),
        pathJoin(localAppData, 'Programs', 'hermes', 'hermes.exe'),
      );
    }
    if (appData) {
      candidates.push(pathJoin(appData, 'npm', 'hermes.cmd'));
    }
    if (userProfile) {
      candidates.push(
        pathJoin(userProfile, '.hermes', 'bin', 'hermes.exe'),
        pathJoin(userProfile, '.local', 'bin', 'hermes.exe'),
        pathJoin(userProfile, '.local', 'bin', 'hermes.cmd'),
      );
    }
  } else {
    const home = readEnvValueCaseInsensitive(safeEnv, 'HOME') || os.homedir();
    if (home) {
      candidates.push(
        pathJoin(home, '.hermes', 'bin', 'hermes'),
        pathJoin(home, '.local', 'bin', 'hermes'),
      );
    }
  }
  return candidates;
}

/**
 * 同步定位本机 hermes 可执行文件（优先级：HERMES_CLI_PATH -> PATH/PATHEXT -> 常见安装位与包管理器 -> where.exe）。
 */
export function resolveHermesExeSync({
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  platform = process.platform,
  explicitPath = null,
  onTimeout = null,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  return discoverExecutableSync({
    names: ['hermes'],
    envVar: 'HERMES_CLI_PATH',
    explicitPath,
    extraCandidates: buildHermesExtraCandidates(safeEnv, { platform }),
    env: safeEnv,
    fsImpl,
    spawnSyncFn,
    platform,
    onTimeout,
  });
}

/**
 * 异步定位本机 hermes 可执行文件（优先级：HERMES_CLI_PATH -> PATH/PATHEXT -> 常见安装位与包管理器 -> where.exe；未找到返回 null）。
 */
export async function resolveHermesExe({
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  execFileFn = defaultExecFile,
  platform = process.platform,
  explicitPath = null,
  totalTimeoutMs = null,
  signal = null,
  onTimeout = null,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const exe = await discoverExecutableAsync({
    names: ['hermes'],
    envVar: 'HERMES_CLI_PATH',
    explicitPath,
    extraCandidates: buildHermesExtraCandidates(safeEnv, { platform }),
    env: safeEnv,
    fsImpl,
    spawnSyncFn,
    execFileFn,
    platform,
    totalTimeoutMs,
    signal,
    onTimeout,
  });
  return exe || null;
}

/**
 * 异步探测 hermes CLI 可用性；预算耗尽/中止与未安装严格区分，绝不将超时误报为未安装。
 */
export async function probeHermesExe(opts = {}) {
  let timedOut = false;
  let aborted = false;
  const callerOnTimeout = typeof opts?.onTimeout === 'function' ? opts.onTimeout : null;
  const exe = await resolveHermesExe({
    ...opts,
    onTimeout: (info) => {
      if (info?.aborted) aborted = true;
      else timedOut = true;
      callerOnTimeout?.(info);
    },
  });
  if (!exe) {
    if (timedOut || aborted) {
      return {
        available: false,
        exe: null,
        reason: timedOut ? 'ETIMEDOUT' : 'ABORTED',
        warnings: [HERMES_PROBE_FAILED_WARNING],
      };
    }
    return {
      available: false,
      exe: null,
      reason: HERMES_NOT_FOUND_REASON,
      warnings: [HERMES_NOT_INSTALLED_WARNING],
    };
  }
  return {
    available: true,
    exe,
    reason: null,
    warnings: [],
  };
}

/**
 * 同步探测 hermes CLI 可用性；底层超时/中止与未安装严格区分，绝不将超时误报为未安装。
 */
export function probeHermesExeSync(opts = {}) {
  let timedOut = false;
  let aborted = false;
  const callerOnTimeout = typeof opts?.onTimeout === 'function' ? opts.onTimeout : null;
  const exe = resolveHermesExeSync({
    ...opts,
    onTimeout: (info) => {
      if (info?.aborted) aborted = true;
      else timedOut = true;
      callerOnTimeout?.(info);
    },
  });
  if (!exe) {
    if (timedOut || aborted) {
      return {
        available: false,
        exe: null,
        reason: timedOut ? 'ETIMEDOUT' : 'ABORTED',
        warnings: [HERMES_PROBE_FAILED_WARNING],
      };
    }
    return {
      available: false,
      exe: null,
      reason: HERMES_NOT_FOUND_REASON,
      warnings: [HERMES_NOT_INSTALLED_WARNING],
    };
  }
  return {
    available: true,
    exe,
    reason: null,
    warnings: [],
  };
}

function makeSafeMemorySegment(raw, label) {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `resolveHermesMemoryKey 缺少合法 ${label}。`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `resolveHermesMemoryKey 缺少合法 ${label}。`);
  }
  const slug = trimmed
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48) || 'id';
  const hash = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 12);
  return `${slug}-${hash}`;
}

/**
 * 计算 Hermes 逻辑记忆域键与相对路径分段（纯函数，零 dataDir 依赖、零磁盘 I/O）。
 * 所有分段附加 SHA-256 短哈希，防 Windows 大小写折叠或特殊字符碰撞。
 */
export function resolveHermesMemoryKey({
  memoryScope = 'case',
  runId = null,
  caseId = null,
  memberId = null,
  projectKey = null,
  workerId = null,
} = {}) {
  const effectiveScope = memoryScope === null || memoryScope === undefined ? 'case' : memoryScope;
  if (typeof effectiveScope !== 'string' || !MEMORY_SCOPES.includes(effectiveScope)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `resolveHermesMemoryKey memoryScope 非法：${String(memoryScope)}`,
    );
  }

  let relParts;
  let memoryKey;
  if (effectiveScope === 'run') {
    const segRun = makeSafeMemorySegment(runId, 'runId');
    relParts = ['run', segRun];
    memoryKey = `hermes:run:${segRun}`;
  } else if (effectiveScope === 'case') {
    const segCase = makeSafeMemorySegment(caseId, 'caseId');
    if (memberId !== null && memberId !== undefined && String(memberId).trim() !== '') {
      const segMember = makeSafeMemorySegment(String(memberId), 'memberId');
      relParts = ['case', segCase, segMember];
      memoryKey = `hermes:case:${segCase}:${segMember}`;
    } else {
      relParts = ['case', segCase];
      memoryKey = `hermes:case:${segCase}`;
    }
  } else if (effectiveScope === 'project') {
    const segProj = makeSafeMemorySegment(projectKey, 'projectKey');
    relParts = ['project', segProj];
    memoryKey = `hermes:project:${segProj}`;
  } else {
    const segWorker = makeSafeMemorySegment(workerId, 'workerId');
    relParts = ['worker', segWorker];
    memoryKey = `hermes:worker:${segWorker}`;
  }

  return {
    memoryKey,
    memoryScope: effectiveScope,
    relParts,
  };
}

/**
 * 构造 Hermes ACP 子进程环境：
 * - 经 buildWorkerEnv 剔除宿主敏感变量，保留 LOCALAPPDATA / APPDATA / USERPROFILE 及外部已设 HERMES_HOME；
 * - 大小写不敏感移除 HERMES_IGNORE_RULES / HERMES_ACCEPT_HOOKS 后强制注入会话级隔离变量与 AGY_OVERSEER_WORKER_ROLE=hermes；
 * - 仅当 explicitHermesHome 非空时才大小写不敏感删除并覆写 HERMES_HOME（默认绝不覆写为空目录、绝不复制用户凭据）。
 */
export function buildHermesEnv(baseEnv = process.env, explicitHermesHome = null) {
  const cleaned = buildWorkerEnv(baseEnv);
  const homeOverride =
    typeof explicitHermesHome === 'string' && explicitHermesHome.trim()
      ? explicitHermesHome.trim()
      : null;
  for (const key of Object.keys(cleaned)) {
    const upper = key.toUpperCase();
    if (
      upper === 'HERMES_IGNORE_RULES' ||
      upper === 'HERMES_ACCEPT_HOOKS' ||
      (homeOverride && upper === 'HERMES_HOME')
    ) {
      delete cleaned[key];
    }
  }
  cleaned.AGY_OVERSEER_WORKER_ROLE = 'hermes';
  cleaned.HERMES_IGNORE_RULES = '1';
  cleaned.HERMES_ACCEPT_HOOKS = '1';
  if (homeOverride) {
    cleaned.HERMES_HOME = homeOverride;
  }
  return cleaned;
}

/**
 * 解析 Hermes ACP configOption 候选值：
 * - choices 为空时原样透传；
 * - 精确命中优先；
 * - 仅当 allowProviderSuffix === true 且请求值不含 ':' 时，允许唯一 provider:suffix 后缀匹配；
 * - 跨 provider 多项命中返回 { ok: false, ambiguous: true }；显式带 provider: 未命中绝不剥离或跨源替换。
 */
export function resolveHermesChoiceValue(choices, requestedValue, { allowProviderSuffix = false } = {}) {
  if (!Array.isArray(choices) || choices.length === 0) {
    return { ok: true, value: requestedValue };
  }
  const exact = choices.find((c) => c?.value === requestedValue);
  if (exact) {
    return { ok: true, value: exact.value };
  }
  if (allowProviderSuffix === true && typeof requestedValue === 'string' && !requestedValue.includes(':')) {
    const hits = choices.filter(
      (c) =>
        typeof c?.value === 'string' &&
        c.value.includes(':') &&
        c.value.slice(c.value.indexOf(':') + 1) === requestedValue,
    );
    if (hits.length === 1) {
      return { ok: true, value: hits[0].value };
    }
    if (hits.length > 1) {
      return { ok: false, ambiguous: true };
    }
  }
  return { ok: false, ambiguous: false };
}
