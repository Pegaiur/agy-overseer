// packages/platform/src/hermes-exe.ts — Hermes CLI 探测、逻辑记忆键（零磁盘 I/O）与 hermesHome 规范化

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { buildWorkerEnv } from './env.ts';
import {
  classifyProbeStopError,
  isExecutableFile,
  resolveExecutable,
  type ExecutableFsLike,
  type ProbeStopInfo,
} from './executable.ts';
import { decodeLocalPathOrFileUri, realpathSafe } from './layout.ts';
import { assertSafeLocalPath, foldPathKey } from './path-lexical.ts';
import {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  resolveDriverProbeTimeoutMs,
} from './probe-config.ts';

export const DEFAULT_HERMES_PROBE_TIMEOUT_MS = DEFAULT_DRIVER_PROBE_TIMEOUT_MS;

export type HermesMemoryScope = 'run' | 'case' | 'project' | 'worker';

export interface ResolveHermesExecutableOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly commonPaths?: readonly string[];
  readonly fsOps?: ExecutableFsLike;
  readonly onTimeout?: (info: ProbeStopInfo) => void;
}

export interface HermesCliProbeResult {
  readonly available: boolean;
  readonly exe: string | null;
  readonly reason: string | null;
  readonly warnings: readonly string[];
}

export interface HermesProbeExecResult {
  readonly ok: boolean;
  readonly code?: string | number | null;
  readonly timedOut?: boolean;
  readonly aborted?: boolean;
  readonly message?: string;
}

export type HermesProbeExecutor = (
  exe: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
) => Promise<HermesProbeExecResult>;

export interface ProbeHermesCliOptions extends ResolveHermesExecutableOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly resolveExe?: (opts: ResolveHermesExecutableOptions) => string | null;
  readonly execProbe?: HermesProbeExecutor;
}

function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  keyName: string,
): string | undefined {
  if (typeof env[keyName] === 'string') return env[keyName];
  const upper = keyName.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function setEnvCaseInsensitive(env: Record<string, string>, key: string, value: string): void {
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper && existing !== key) {
      delete env[existing];
    }
  }
  env[key] = value;
}

function buildDefaultCommonHermesPaths(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  homeDir?: string,
): string[] {
  const out: string[] = [];
  const effectiveHome =
    homeDir ??
    (platform === 'win32'
      ? (getEnvCaseInsensitive(env, 'USERPROFILE') ?? getEnvCaseInsensitive(env, 'HOME'))
      : getEnvCaseInsensitive(env, 'HOME'));

  if (platform === 'win32') {
    const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA');
    if (localAppData && localAppData.trim().length > 0) {
      out.push(
        path.join(localAppData, 'Programs', 'hermes', 'hermes.exe'),
        path.join(localAppData, 'Programs', 'hermes', 'hermes.cmd'),
        path.join(localAppData, 'hermes', 'bin', 'hermes.exe'),
        path.join(localAppData, 'hermes', 'bin', 'hermes.cmd'),
      );
    }
    if (effectiveHome && effectiveHome.trim().length > 0) {
      out.push(
        path.join(effectiveHome, '.hermes', 'bin', 'hermes.exe'),
        path.join(effectiveHome, '.hermes', 'bin', 'hermes.cmd'),
        path.join(effectiveHome, '.local', 'bin', 'hermes.exe'),
        path.join(effectiveHome, '.local', 'bin', 'hermes.cmd'),
      );
    }
  } else {
    if (effectiveHome && effectiveHome.trim().length > 0) {
      out.push(
        path.join(effectiveHome, '.hermes', 'bin', 'hermes'),
        path.join(effectiveHome, '.local', 'bin', 'hermes'),
      );
    }
    out.push('/opt/homebrew/bin/hermes', '/usr/local/bin/hermes');
  }
  return out;
}

/**
 * 解析 Hermes CLI 可执行文件：
 * 1. 优先显式 HERMES_CLI_PATH；
 * 2. PATH 扫描；
 * 3. 常见安装路径（若显式传入 commonPaths 则按其覆盖，未传自定义 env 时回退 os.homedir()）。
 */
export function resolveHermesExecutable(
  options: ResolveHermesExecutableOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  let stopInfo: ProbeStopInfo | null = null;
  const markStop = (info: ProbeStopInfo) => {
    if (!stopInfo) {
      stopInfo = info;
      options.onTimeout?.(info);
    }
  };

  const explicit = getEnvCaseInsensitive(env, 'HERMES_CLI_PATH')?.trim();
  const exeCheckOpts = {
    env,
    platform,
    onTimeout: markStop,
    ...(options.fsOps ? { fsOps: options.fsOps } : {}),
  };
  if (explicit && explicit.length > 0) {
    const resolvedExplicit = resolveExecutable(explicit, {
      ...exeCheckOpts,
      cwd: options.cwd,
    });
    if (resolvedExplicit) return resolvedExplicit;
    if (stopInfo) return null;
    if (isExecutableFile(explicit, exeCheckOpts)) return explicit;
    return null;
  }

  const fromPath = resolveExecutable('hermes', {
    ...exeCheckOpts,
    cwd: options.cwd,
  });
  if (fromPath) return fromPath;
  // PATH 阶段遇超时/中止严禁继续降级到常见安装路径旧副本
  if (stopInfo) return null;

  const fallbackHome = options.env ? undefined : os.homedir();
  const candidates =
    options.commonPaths !== undefined
      ? [...options.commonPaths]
      : buildDefaultCommonHermesPaths(env, platform, options.homeDir ?? fallbackHome);

  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    if (isExecutableFile(trimmed, exeCheckOpts)) {
      return trimmed;
    }
    if (stopInfo) return null;
  }

  return null;
}

function defaultExecHermesProbe(
  exe: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): Promise<HermesProbeExecResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ ok: false, aborted: true, code: 'ABORTED' });
  }

  return new Promise<HermesProbeExecResult>((resolve) => {
    let settled = false;
    const finish = (res: HermesProbeExecResult) => {
      if (settled) return;
      settled = true;
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      resolve(res);
    };

    // 复用 Worker 黑名单清洗逻辑，严禁探活子进程继承宿主 ANTIGRAVITY_* / PLUGIN_* 敏感变量
    const cleanEnv = buildWorkerEnv(options.env, 'hermes');

    const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe);
    const cmd = isWinBatch ? (cleanEnv['ComSpec'] ?? cleanEnv['COMSPEC'] ?? 'cmd.exe') : exe;
    const cmdArgs = isWinBatch ? ['/d', '/s', '/c', exe, ...args] : [...args];

    const child = execFile(
      cmd,
      cmdArgs,
      {
        windowsHide: true,
        timeout: Math.max(1, Math.floor(options.timeoutMs)),
        env: cleanEnv,
      },
      (err) => {
        if (!err) {
          finish({ ok: true, code: 0 });
          return;
        }
        if (options.signal?.aborted) {
          finish({ ok: false, aborted: true, code: 'ABORTED', message: err.message });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        if (execErr.killed === true || execErr.code === 'ETIMEDOUT') {
          finish({ ok: false, timedOut: true, code: 'ETIMEDOUT', message: err.message });
          return;
        }
        finish({
          ok: false,
          code: execErr.code ?? 'PROBE_ERROR',
          message: err.message,
        });
      },
    );

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // 忽略中止清理异常
      }
      finish({ ok: false, aborted: true, code: 'ABORTED' });
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * 探测 Hermes CLI 可用性：
 * - 缺失返回 { available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] }；
 * - 超时返回 ETIMEDOUT + hermes_probe_failed，取消返回 ABORTED + hermes_probe_failed（绝不误报未安装）。
 */
export async function probeHermesCli(
  options: ProbeHermesCliOptions = {},
): Promise<HermesCliProbeResult> {
  if (options.signal?.aborted) {
    return {
      available: false,
      exe: null,
      reason: 'ABORTED',
      warnings: ['hermes_probe_failed'],
    };
  }

  const env = options.env ?? process.env;
  const timeoutMs = resolveDriverProbeTimeoutMs({
    explicitMs: options.timeoutMs,
    env,
  });
  const resolveFn = options.resolveExe ?? resolveHermesExecutable;
  let resolveStop: ProbeStopInfo | null = null;
  const callerOnTimeout = options.onTimeout;
  const onResolveTimeout = (info: ProbeStopInfo) => {
    if (!resolveStop) resolveStop = info;
    callerOnTimeout?.(info);
  };

  let exe: string | null = null;
  try {
    exe = resolveFn({
      ...options,
      onTimeout: onResolveTimeout,
    });
  } catch (err) {
    const stop = classifyProbeStopError(err);
    if (stop) {
      onResolveTimeout(stop);
    } else {
      return {
        available: false,
        exe: null,
        reason: 'hermes_probe_failed',
        warnings: ['hermes_probe_failed'],
      };
    }
  }

  if (!exe) {
    const stop = resolveStop as ProbeStopInfo | null;
    if (stop !== null || options.signal?.aborted) {
      const timedOut = Boolean(stop?.timedOut) && !options.signal?.aborted;
      return {
        available: false,
        exe: null,
        reason: timedOut ? 'ETIMEDOUT' : 'ABORTED',
        warnings: ['hermes_probe_failed'],
      };
    }
    return {
      available: false,
      exe: null,
      reason: 'executable_not_found',
      warnings: ['hermes_not_installed'],
    };
  }

  if (options.signal?.aborted) {
    return {
      available: false,
      exe,
      reason: 'ABORTED',
      warnings: ['hermes_probe_failed'],
    };
  }

  const execProbe = options.execProbe ?? defaultExecHermesProbe;
  const cleanedProbeEnv = buildWorkerEnv(env, 'hermes');
  try {
    const res = await execProbe(exe, ['acp', '--help'], {
      timeoutMs,
      signal: options.signal,
      env: cleanedProbeEnv,
    });
    if (res.ok) {
      return {
        available: true,
        exe,
        reason: null,
        warnings: [],
      };
    }
    if (res.aborted || res.code === 'ABORTED' || options.signal?.aborted) {
      return {
        available: false,
        exe,
        reason: 'ABORTED',
        warnings: ['hermes_probe_failed'],
      };
    }
    if (res.timedOut || res.code === 'ETIMEDOUT') {
      return {
        available: false,
        exe,
        reason: 'ETIMEDOUT',
        warnings: ['hermes_probe_failed'],
      };
    }
    return {
      available: false,
      exe,
      reason: 'hermes_probe_failed',
      warnings: ['hermes_probe_failed'],
    };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (options.signal?.aborted || code === 'ABORTED' || code === 'ABORT_ERR') {
      return {
        available: false,
        exe,
        reason: 'ABORTED',
        warnings: ['hermes_probe_failed'],
      };
    }
    if (code === 'ETIMEDOUT') {
      return {
        available: false,
        exe,
        reason: 'ETIMEDOUT',
        warnings: ['hermes_probe_failed'],
      };
    }
    return {
      available: false,
      exe,
      reason: 'hermes_probe_failed',
      warnings: ['hermes_probe_failed'],
    };
  }
}

const DIRECT_SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** 确定性逻辑记忆分段编码（零磁盘 I/O）：保留安全短标识符，含特殊字符或超长时追加 SHA-256 短哈希防碰撞。 */
export function makeSafeMemorySegment(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'empty';
  if (DIRECT_SAFE_SEGMENT_RE.test(trimmed)) {
    return trimmed;
  }
  const digest = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 12);
  const safePrefix = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return safePrefix.length > 0 ? `${safePrefix}_${digest}` : `seg_${digest}`;
}

export interface ResolveHermesMemoryKeyInput {
  readonly runId: string;
  readonly caseId?: string | null;
  readonly memberId?: string | null;
  readonly workerId?: string | null;
  readonly checkoutKey?: string | null;
  readonly projectId?: string | null;
  readonly cwd?: string | null;
  readonly independentBlind?: boolean;
  /** 优先级：运行输入 > 成员 > 预设 > 驱动默认 > (有 caseId 默认 case，无 caseId 默认 run)。 */
  readonly runMemoryScope?: string | null;
  readonly memberMemoryScope?: string | null;
  readonly presetMemoryScope?: string | null;
  readonly driverDefaultScope?: string | null;
}

export interface ResolvedHermesMemoryKey {
  readonly memoryScope: HermesMemoryScope;
  readonly memoryKey: string;
}

function parseOptionalScope(value: string | null | undefined): HermesMemoryScope | null {
  if (value === 'run' || value === 'case' || value === 'project' || value === 'worker') {
    return value;
  }
  return null;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeLexicalProjectTarget(
  input: ResolveHermesMemoryKeyInput,
  fallbackRunId: string,
): string {
  const checkoutKey = nonEmpty(input.checkoutKey);
  if (checkoutKey) {
    const match = /^(git|dir):(.*)$/i.exec(checkoutKey);
    if (match) {
      const prefix = match[1]!.toLowerCase();
      const rest = match[2]!.trim();
      return rest.length > 0 ? `${prefix}:${foldPathKey(rest)}` : `${prefix}:`;
    }
    return foldPathKey(checkoutKey);
  }
  const projectId = nonEmpty(input.projectId);
  if (projectId) return projectId;
  const cwd = nonEmpty(input.cwd);
  if (cwd) return foldPathKey(cwd);
  return fallbackRunId;
}

/**
 * 零磁盘 I/O 计算 Hermes 逻辑记忆域与互斥键：
 * - 独立盲审强制 run 域；
 * - 优先级：runMemoryScope > memberMemoryScope > presetMemoryScope > driverDefaultScope > (有 caseId 默认 case，无 caseId 默认 run)；
 * - 生成 hermes:run:<R> / hermes:case:<C>[:<M>] / hermes:project:<P> / hermes:worker:<W>。
 */
export function resolveHermesMemoryKey(
  input: ResolveHermesMemoryKeyInput,
): ResolvedHermesMemoryKey {
  const caseId = nonEmpty(input.caseId);
  const memberId = nonEmpty(input.memberId);
  const runId = nonEmpty(input.runId) ?? 'run';

  let scope: HermesMemoryScope;
  if (input.independentBlind === true) {
    scope = 'run';
  } else {
    scope =
      parseOptionalScope(input.runMemoryScope) ??
      parseOptionalScope(input.memberMemoryScope) ??
      parseOptionalScope(input.presetMemoryScope) ??
      parseOptionalScope(input.driverDefaultScope) ??
      (caseId ? 'case' : 'run');
  }

  if (scope === 'case' && !caseId) {
    scope = 'run';
  }

  switch (scope) {
    case 'run':
      return {
        memoryScope: 'run',
        memoryKey: `hermes:run:${makeSafeMemorySegment(runId)}`,
      };
    case 'case': {
      const caseSeg = makeSafeMemorySegment(caseId!);
      const memberSeg = memberId ? makeSafeMemorySegment(memberId) : null;
      return {
        memoryScope: 'case',
        memoryKey: memberSeg ? `hermes:case:${caseSeg}:${memberSeg}` : `hermes:case:${caseSeg}`,
      };
    }
    case 'project': {
      const target = normalizeLexicalProjectTarget(input, runId);
      return {
        memoryScope: 'project',
        memoryKey: `hermes:project:${makeSafeMemorySegment(target)}`,
      };
    }
    case 'worker': {
      const target = nonEmpty(input.workerId) ?? memberId ?? runId;
      return {
        memoryScope: 'worker',
        memoryKey: `hermes:worker:${makeSafeMemorySegment(target)}`,
      };
    }
  }
}

/**
 * 规范化显式传入的 hermesHome 路径并严格拒绝网络/UNC、设备路径与 NTFS ADS（含 percent 编码绕过）。
 * 空/空白返回 null（表示沿用用户默认 HOME/HERMES_HOME）。
 */
export function normalizeExplicitHermesHome(
  rawPath: string | null | undefined,
  cwd: string = process.cwd(),
): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;

  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'hermesHome 包含非法控制字符。',
      { reason: 'invalid_hermes_home' },
    );
  }

  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    // 非 percent 编码原样保留
  }

  if (/[\x00-\x1f\x7f]/.test(decoded)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'hermesHome 包含非法控制字符。',
      { reason: 'invalid_hermes_home' },
    );
  }

  let localTarget = decoded;
  if (/^file:\/\//i.test(trimmed) || /^file:\/\//i.test(decoded)) {
    const uriInput = /^file:\/\//i.test(trimmed) ? trimmed : decoded;
    try {
      localTarget = decodeLocalPathOrFileUri(uriInput, 'hermesHome');
    } catch (err) {
      if (err instanceof ContractError) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, err.message, {
          reason: 'invalid_hermes_home',
        });
      }
      throw err;
    }
    if (/[\x00-\x1f\x7f]/.test(localTarget)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'hermesHome 包含非法控制字符。',
        { reason: 'invalid_hermes_home' },
      );
    }
    assertSafeLocalPath(localTarget, {
      fieldName: 'hermesHome',
      reasonOverride: 'invalid_hermes_home',
    });
  } else {
    assertSafeLocalPath(trimmed, { fieldName: 'hermesHome', reasonOverride: 'invalid_hermes_home' });
    assertSafeLocalPath(decoded, { fieldName: 'hermesHome', reasonOverride: 'invalid_hermes_home' });
  }

  const resolved = path.resolve(cwd, localTarget);
  assertSafeLocalPath(resolved, { fieldName: 'hermesHome', reasonOverride: 'invalid_hermes_home' });

  const realResolved = realpathSafe(resolved);
  assertSafeLocalPath(realResolved, { fieldName: 'hermesHome', reasonOverride: 'invalid_hermes_home' });

  return realResolved;
}

/**
 * 构造 Hermes Worker 子进程环境：
 * - 经 buildWorkerEnv 清洗宿主敏感变量并注入 AGY_OVERSEER_WORKER_ROLE=hermes；
 * - 默认继承 HOME / USERPROFILE / 外部 HERMES_HOME；
 * - 大小写不敏感设置 HERMES_IGNORE_RULES=1、HERMES_ACCEPT_HOOKS=1；
 * - 仅显式非空 explicitHermesHome 时覆写 HERMES_HOME（并拒绝网络/UNC 路径）。
 */
export function buildHermesWorkerEnv(
  baseEnv: Readonly<Record<string, unknown>>,
  explicitHermesHome?: string | null,
  cwd?: string,
): { readonly env: Record<string, string>; readonly resolvedHermesHome: string | null } {
  const cleanEnv = buildWorkerEnv(baseEnv, 'hermes');
  setEnvCaseInsensitive(cleanEnv, 'HERMES_IGNORE_RULES', '1');
  setEnvCaseInsensitive(cleanEnv, 'HERMES_ACCEPT_HOOKS', '1');

  const resolvedHermesHome = normalizeExplicitHermesHome(explicitHermesHome, cwd);
  if (resolvedHermesHome !== null) {
    setEnvCaseInsensitive(cleanEnv, 'HERMES_HOME', resolvedHermesHome);
  }
  return { env: cleanEnv, resolvedHermesHome };
}
