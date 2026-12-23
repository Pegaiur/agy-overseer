// packages/platform/src/workspace.ts — Windows 路径词法折叠与 Git 工作区只读探测

import { execFile } from 'node:child_process';
import path from 'node:path';
import type { WorkspaceProbeResult } from '@ovsr/protocol';
import { realpathSafe } from './layout.ts';

/**
 * 规范化 Windows / POSIX 路径词法折叠：
 * - 去除 \\?\UNC\ 与 \\?\ / \\.\ 扩展前缀；
 * - 统一斜杠为 `/` 并折叠 `.` / `..`（保留 UNC 前导 `//`）；
 * - 盘符统一大写（如 `c:/repo` -> `C:/repo`）；
 * - 去除非根目录尾部斜杠（保留 `C:/` 与 `/`）。
 */
export function normalizeWinPath(rawPath: string): string {
  let text = rawPath.trim();
  let isUnc = false;

  if (/^\\\\\?\\UNC\\/i.test(text)) {
    text = `//${text.slice(8)}`;
    isUnc = true;
  } else if (/^\\\\[?.]\\/.test(text)) {
    text = text.slice(4);
  }

  text = text.replaceAll('\\', '/');
  if (text.startsWith('//')) {
    isUnc = true;
  }

  if (isUnc) {
    const rest = text.replace(/^\/+/, '');
    const normalizedRest = path.posix.normalize(rest).replace(/\/+$/, '');
    return `//${normalizedRest}`;
  }

  let normalized = path.posix.normalize(text);
  const driveMatch = /^([a-zA-Z]):(\/.*)?$/.exec(normalized);
  if (driveMatch) {
    const drive = driveMatch[1]!.toUpperCase();
    const rest = driveMatch[2] ?? '/';
    const trimmedRest = rest.length > 1 ? rest.replace(/\/+$/, '') : rest;
    return `${drive}:${trimmedRest}`;
  }

  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

/** 用于主键与幂等比对的折叠路径键：Windows 盘符/UNC 路径或 win32 平台下小写折叠，POSIX 保持大小写。 */
export function foldPathKey(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const norm = normalizeWinPath(rawPath);
  const isWinLike = platform === 'win32' || /^[A-Z]:\//.test(norm) || norm.startsWith('//');
  return isWinLike ? norm.toLowerCase() : norm;
}

/** Windows 大小写不敏感词法包含判定（严格守住目录边界，绝不把 C:/repo2 误判在 C:/repo 内）。 */
export function isWithinRootWin(candidatePath: string, rootPath: string): boolean {
  const cand = normalizeWinPath(candidatePath).toLowerCase();
  const root = normalizeWinPath(rootPath).toLowerCase();
  if (cand === root) return true;
  if (root.endsWith('/')) {
    return cand.startsWith(root);
  }
  return cand.startsWith(`${root}/`);
}

export interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly errorCode?: string;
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
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
        },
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
        const execErr = err as NodeJS.ErrnoException & { code?: string | number };
        resolve({
          ok: false,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: typeof execErr.code === 'number' ? execErr.code : null,
          errorCode: typeof execErr.code === 'string' ? execErr.code : undefined,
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
