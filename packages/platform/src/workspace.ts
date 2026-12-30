// packages/platform/src/workspace.ts — Windows 路径词法折叠与 Git 工作区只读探测

import { execFile } from 'node:child_process';
import path from 'node:path';
import { ContractError, type StopEvidence, type WorkspaceProbeResult } from '@ovsr/protocol';
import { setEnvCaseInsensitive } from './env.ts';
import {
  resolveExecutable,
  type ExecutableFsLike,
  type ProbeStopInfo,
} from './executable.ts';
import { realpathSafe, type RealpathResolver } from './layout.ts';
import {
  foldPathKey,
  isNativeAbsoluteLocalPath,
  isWithinRootWin,
  normalizeWinPath,
} from './path-lexical.ts';
import { buildWinCmdSpawnSpec, type WinCmdSpawnSpec } from './spawn-process.ts';

export { foldPathKey, isWithinRootWin, normalizeWinPath };

export interface ResolveGitExecutableOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
  readonly fsOps?: ExecutableFsLike;
  readonly onTimeout?: (info: ProbeStopInfo) => void;
  /** 探测超时或中止时默认抛带 code='ETIMEDOUT'|'ABORTED' 的错误，禁止静默降级或误报缺失。 */
  readonly throwOnTimeout?: boolean;
}

/** 经 PATH 定位本机 git 可执行文件；遇 ETIMEDOUT / ABORTED 传播停止错误，严禁静默降级。 */
export function resolveGitExecutable(
  options: ResolveGitExecutableOptions = {},
): string | null {
  let stopInfo: ProbeStopInfo | null = null;
  const exe = resolveExecutable('git', {
    env: options.env,
    platform: options.platform,
    cwd: options.cwd,
    fsOps: options.fsOps,
    onTimeout: (info) => {
      if (!stopInfo) {
        stopInfo = info;
        options.onTimeout?.(info);
      }
    },
  });
  if (exe) return exe;
  const stop = stopInfo as ProbeStopInfo | null;
  if (stop !== null && options.throwOnTimeout !== false) {
    const code = stop.aborted ? 'ABORTED' : 'ETIMEDOUT';
    const err = new Error(`探测 git 可执行文件超时或中止（${code}）。`) as NodeJS.ErrnoException;
    err.code = code;
    throw err;
  }
  return null;
}

export interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly errorCode?: string;
  readonly timedOut?: boolean;
  readonly stopEvidence?: StopEvidence;
  readonly stopConfirmed?: boolean;
}

export type GitProbeExecutor = (
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<GitExecResult>;

export interface ProbeWorkspaceOptions {
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly realpath?: (p: string) => string;
  readonly execGit?: GitProbeExecutor;
}

const DEFAULT_GIT_TIMEOUT_MS = 3_000;

function defaultExecGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<GitExecResult> {
  let gitExe: string | null;
  try {
    gitExe = resolveGitExecutable();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const errorCode = code === 'ABORTED' ? 'ABORTED' : 'ETIMEDOUT';
    return Promise.resolve({
      ok: false,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: null,
      errorCode,
      timedOut: errorCode === 'ETIMEDOUT',
    });
  }
  if (!gitExe) {
    return Promise.resolve({
      ok: false,
      stdout: '',
      stderr: '未找到可用的本地 git 可执行文件。',
      exitCode: null,
      errorCode: 'ENOENT',
    });
  }

  const childEnv: Record<string, string | undefined> = { ...process.env };
  setEnvCaseInsensitive(childEnv, 'GIT_OPTIONAL_LOCKS', '0');
  setEnvCaseInsensitive(childEnv, 'GIT_TERMINAL_PROMPT', '0');

  let spec: WinCmdSpawnSpec;
  try {
    spec = buildWinCmdSpawnSpec(gitExe, ['-C', cwd, ...args], childEnv, process.platform);
  } catch (err) {
    return Promise.resolve({
      ok: false,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: null,
      errorCode: err instanceof ContractError ? err.code : 'INVALID_INPUT',
    });
  }

  return new Promise((resolve) => {
    execFile(
      spec.command,
      [...spec.args],
      {
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        env: childEnv,
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({
            ok: true,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            exitCode: 0,
          });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & {
          code?: string | number;
          killed?: boolean;
          signal?: string | null;
        };
        const timedOut =
          execErr.killed === true ||
          execErr.code === 'ETIMEDOUT' ||
          execErr.signal === 'SIGTERM';
        resolve({
          ok: false,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: typeof execErr.code === 'number' ? execErr.code : null,
          errorCode: timedOut
            ? 'ETIMEDOUT'
            : typeof execErr.code === 'string'
              ? execErr.code
              : undefined,
          ...(timedOut ? { timedOut: true } : {}),
        });
      },
    );
  });
}

function computeRelativePosix(rootNorm: string, cwdNorm: string): string {
  const rootLower = rootNorm.toLowerCase();
  const cwdLower = cwdNorm.toLowerCase();
  if (cwdLower === rootLower) return '.';
  const prefix = rootNorm.endsWith('/') ? rootLower : `${rootLower}/`;
  if (cwdLower.startsWith(prefix)) {
    const rel = cwdNorm.slice(prefix.length).replace(/^\/+/, '');
    return rel.length > 0 ? rel : '.';
  }
  return '.';
}

/**
 * 规范化历史 frozenCwd / checkoutRoot 比较键：
 * 去除 fs.existsSync 短路以保留已删子目录的祖先 8.3/Junction 解析；
 * 仅当目标平台与本机一致且输入符合安全本机绝对本地路径语法时调 realpathSafe，跨平台合成路径绝不误调本机 realpath/path.resolve。
 */
export function foldFrozenCwdKey(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
  resolveReal?: RealpathResolver,
): string {
  const trimmed = rawPath.trim();
  const shouldResolveReal =
    platform === process.platform && isNativeAbsoluteLocalPath(trimmed, platform);
  const candidate = shouldResolveReal ? realpathSafe(trimmed, resolveReal) : trimmed;
  return foldPathKey(normalizeWinPath(candidate), platform);
}

/** 保留 `git:` / `dir:` 前缀的物理检出键折叠助手（仅用于事务外或读路径，无前缀时等价 foldFrozenCwdKey）。 */
export function foldPhysicalCheckoutKey(
  rawKey: string,
  platform: NodeJS.Platform = process.platform,
  resolveReal?: RealpathResolver,
): string {
  const trimmed = rawKey.trim();
  const match = /^(git|dir):(.*)$/i.exec(trimmed);
  if (!match) {
    return foldFrozenCwdKey(trimmed, platform, resolveReal);
  }
  const prefix = match[1]!.toLowerCase();
  const rest = match[2]!.trim();
  return rest.length > 0 ? `${prefix}:${foldFrozenCwdKey(rest, platform, resolveReal)}` : `${prefix}:`;
}

export interface PhysicalCheckoutComparisonInput {
  readonly sourceCheckoutRoot?: string | null;
  readonly sourceCheckoutKey?: string | null;
  readonly targetCheckoutRoot?: string | null;
  readonly targetCheckoutKey?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly resolveReal?: RealpathResolver;
}

/** 单源物理检出一致性判定（供 @ovsr/store 与 @ovsr/drivers 共享，严禁放宽至 repoKey/commonDir）。 */
export function isSamePhysicalCheckout(params: PhysicalCheckoutComparisonInput): boolean {
  const platform = params.platform ?? process.platform;
  const { resolveReal } = params;
  const srcKey =
    typeof params.sourceCheckoutKey === 'string' && params.sourceCheckoutKey.trim().length > 0
      ? foldPhysicalCheckoutKey(params.sourceCheckoutKey, platform, resolveReal)
      : undefined;
  const tgtKey =
    typeof params.targetCheckoutKey === 'string' && params.targetCheckoutKey.trim().length > 0
      ? foldPhysicalCheckoutKey(params.targetCheckoutKey, platform, resolveReal)
      : undefined;
  if (srcKey && tgtKey && srcKey.startsWith('git:') && srcKey === tgtKey) {
    return true;
  }
  const srcRoot =
    typeof params.sourceCheckoutRoot === 'string' && params.sourceCheckoutRoot.trim().length > 0
      ? params.sourceCheckoutRoot.trim()
      : undefined;
  const tgtRoot =
    typeof params.targetCheckoutRoot === 'string' && params.targetCheckoutRoot.trim().length > 0
      ? params.targetCheckoutRoot.trim()
      : undefined;
  if (srcRoot && tgtRoot) {
    return (
      foldFrozenCwdKey(srcRoot, platform, resolveReal) ===
      foldFrozenCwdKey(tgtRoot, platform, resolveReal)
    );
  }
  return false;
}

/**
 * Git 工作区只读探测：
 * - git 仓库：checkoutKey=`git:<checkoutRoot>`, repoKey=`git:<commonDir>`, gitState='git'
 * - 明确非 git 目录：checkoutKey=repoKey=`dir:<cwd>`, gitState='non_git'
 * - 探测异常/不可知：checkoutKey=repoKey=`dir:<cwd>`, gitState='unknown', 附带 gitProbeAnchor 供祖先重叠判定
 */
export async function probeWorkspace(
  cwd: string,
  options: ProbeWorkspaceOptions = {},
): Promise<WorkspaceProbeResult> {
  const platform = options.platform ?? process.platform;
  const resolveReal = options.realpath ?? realpathSafe;
  const execGit = options.execGit ?? defaultExecGit;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  const realCwd = resolveReal(cwd);
  const normCwd = normalizeWinPath(realCwd);
  const foldedCwd = foldPathKey(normCwd, platform);

  const probe = await execGit(
    realCwd,
    ['rev-parse', '--show-toplevel', '--git-common-dir'],
    timeoutMs,
  );

  if (probe.ok) {
    const lines = probe.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length >= 2) {
      const rawTopLevel = lines[0]!;
      const rawCommonDir = lines[1]!;
      const resolvedCommon = path.isAbsolute(rawCommonDir)
        ? rawCommonDir
        : path.resolve(realCwd, rawCommonDir);

      const checkoutRoot = normalizeWinPath(resolveReal(rawTopLevel));
      const commonRoot = normalizeWinPath(resolveReal(resolvedCommon));
      const checkoutKey = `git:${foldPathKey(checkoutRoot, platform)}`;
      const repoKey = `git:${foldPathKey(commonRoot, platform)}`;
      const cwdRel = computeRelativePosix(checkoutRoot, normCwd);

      return {
        cwd: normCwd,
        checkoutRoot,
        checkoutKey,
        repoKey,
        cwdRel,
        gitState: 'git',
      };
    }
  }

  const stderrLower = probe.stderr.toLowerCase();
  const isExplicitNonGit =
    !probe.ok &&
    (stderrLower.includes('not a git repository') ||
      stderrLower.includes('not inside a git repository'));

  if (isExplicitNonGit) {
    const dirKey = `dir:${foldedCwd}`;
    return {
      cwd: normCwd,
      checkoutRoot: normCwd,
      checkoutKey: dirKey,
      repoKey: dirKey,
      cwdRel: '.',
      gitState: 'non_git',
    };
  }

  const dirKey = `dir:${foldedCwd}`;
  return {
    cwd: normCwd,
    checkoutRoot: normCwd,
    checkoutKey: dirKey,
    repoKey: dirKey,
    cwdRel: '.',
    gitState: 'unknown',
    gitProbeAnchor: foldedCwd,
  };
}
