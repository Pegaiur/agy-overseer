// packages/drivers/src/worktrees.ts — Git Worktree 创建、原树重挂校验、scope 裁剪与冻结归档

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  type BeforeImageEvidence,
  type FrozenImageEvidence,
  type WorktreeAddedFileEntry,
  type WorktreeAttachment,
  type WorktreeFilesManifest,
  type WorktreeFreezeResult,
  type WorktreeScopeGap,
} from '@ovsr/protocol';
import {
  foldPathKey,
  isWithinRootWin,
  normalizeWinPath,
  realpathSafe,
  resolveExecutable,
  type GitExecResult,
} from '@ovsr/platform';
import {
  detectImageMimeFromMagic,
  MAX_IMAGE_ATTACHMENTS,
  MAX_SINGLE_IMAGE_BYTES,
} from './agy-acp-images.ts';
import {
  classifyWorktreeChanges,
  DEFAULT_MAX_DIFF_BYTES,
  filterUnifiedDiffByScope,
  normalizeCwdRel,
  parseGitLsFilesZ,
  parseGitNameStatusZ,
  translateScopeToCheckout,
  truncateUtf8Safe,
} from './worktree-diff-parse.ts';
import {
  buildFrozenReviewBasis,
  type FrozenDeliveryRef,
} from './worktree-review-basis.ts';

export const MAX_FROZEN_ADDED_FILE_BYTES = 1 * 1024 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 15_000;

export type WorktreeGitExecutor = (
  cwd: string,
  args: readonly string[],
  options: { readonly gitExe: string; readonly timeoutMs: number },
) => Promise<GitExecResult>;

export interface WorktreeManagerOptions {
  readonly baseTempDir?: string;
  readonly runsDir?: string;
  readonly execGit?: WorktreeGitExecutor;
  readonly resolveExe?: (cmd: string) => string | null;
  readonly gitTimeoutMs?: number;
  readonly maxDiffBytes?: number;
  readonly platform?: NodeJS.Platform;
}

export interface CreateWorktreeInput {
  readonly repoCwd: string;
  readonly baselineCommit?: string;
  readonly worktreeDir?: string;
  readonly nameHint?: string;
  readonly scope?: readonly string[];
  readonly gitExe?: string;
}

export interface AttachExistingWorktreeInput {
  readonly worktreePath: string;
  readonly expectedCheckoutRoot?: string;
  readonly cwdRel?: string;
  readonly baselineCommit?: string | null;
  readonly scope?: readonly string[];
  readonly gitExe?: string;
}

export interface InspectChangesInput {
  readonly worktreePath: string;
  readonly baselineCommit: string;
  readonly cwdRel?: string;
  readonly scope?: readonly string[];
  readonly gitExe?: string;
}

export interface InspectChangesResult {
  readonly scopeClipped: true;
  readonly cwdRel: string;
  readonly scope: readonly string[];
  readonly changed: readonly string[];
  readonly added: readonly string[];
  readonly deleted: readonly string[];
  readonly outOfScope: readonly string[];
  readonly scopeGaps: readonly WorktreeScopeGap[];
  readonly diffText: string;
  readonly diffTruncated: boolean;
  readonly diffMaxBytes: number;
}

export interface FreezeDeliveryInput {
  readonly runId: string;
  readonly worktreePath: string;
  readonly baselineCommit: string;
  readonly cwdRel?: string;
  readonly scope?: readonly string[];
  readonly runsDir?: string;
  readonly reportText?: string;
  readonly beforeImages?: readonly BeforeImageEvidence[];
  readonly inspected?: InspectChangesResult;
  readonly previousDelivery?: FrozenDeliveryRef | null;
  readonly gitExe?: string;
}

function defaultExecGit(
  cwd: string,
  args: readonly string[],
  options: { readonly gitExe: string; readonly timeoutMs: number },
): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      options.gitExe,
      ['-C', cwd, ...args],
      {
        windowsHide: true,
        timeout: options.timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 });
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

function assertValidBaselineCommit(commit: string): string {
  if (
    typeof commit !== 'string' ||
    commit.length === 0 ||
    /[\x00-\x1f\x7f\s]/.test(commit) ||
    commit.startsWith('-')
  ) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法 baselineCommit：${JSON.stringify(commit)}`);
  }
  return commit;
}

function computeCwdRelFromRoots(checkoutRootNorm: string, cwdNorm: string): string {
  const rootFold = checkoutRootNorm.toLowerCase();
  const cwdFold = cwdNorm.toLowerCase();
  if (rootFold === cwdFold) return '.';
  const prefix = rootFold.endsWith('/') ? rootFold : `${rootFold}/`;
  if (cwdFold.startsWith(prefix)) {
    const rel = cwdNorm.slice(prefix.length).replace(/^\/+/, '');
    return rel.length > 0 ? rel : '.';
  }
  return '.';
}

function mergeScopeGaps(
  first: readonly WorktreeScopeGap[],
  second: readonly WorktreeScopeGap[],
): WorktreeScopeGap[] {
  const seen = new Set<string>();
  const out: WorktreeScopeGap[] = [];
  for (const gap of [...first, ...second]) {
    const key = `${gap.kind}:${gap.oldPath}->${gap.newPath}:${gap.direction}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(gap);
  }
  return out;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function writeAtomicFile(filePath: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

export function createWorktreeManager(options: WorktreeManagerOptions = {}) {
  const baseTempDir = options.baseTempDir ?? path.join(os.tmpdir(), 'agy-overseer-next-worktrees');
  const defaultRunsDir = options.runsDir;
  const execGit = options.execGit ?? defaultExecGit;
  const resolveExe = options.resolveExe ?? resolveExecutable;
  const gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const platform = options.platform ?? process.platform;

  const getGitExe = (override?: string): string => {
    if (override) return override;
    return resolveExe('git') ?? 'git';
  };

  const gitTopAndCommon = async (
    dir: string,
    gitExe: string,
  ): Promise<{ readonly topLevel: string; readonly commonDir: string }> => {
    const res = await execGit(
      dir,
      ['rev-parse', '--show-toplevel', '--git-common-dir'],
      { gitExe, timeoutMs: gitTimeoutMs },
    );
    if (!res.ok) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `目标目录不是有效的 Git 工作区（${dir}）：${res.stderr.trim() || 'git rev-parse 失败'}`,
      );
    }
    const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    if (lines.length < 2) {
      throw new ContractError(ERROR_CODES.INTERNAL_ERROR, `git rev-parse 输出不完整：${dir}`);
    }
    const topLevel = normalizeWinPath(realpathSafe(lines[0]!));
    const rawCommon = path.isAbsolute(lines[1]!) ? lines[1]! : path.resolve(dir, lines[1]!);
    const commonDir = normalizeWinPath(realpathSafe(rawCommon));
    return { topLevel, commonDir };
  };

  const createWorktree = async (input: CreateWorktreeInput): Promise<WorktreeAttachment> => {
    const gitExe = getGitExe(input.gitExe);
    const realRepoCwd = realpathSafe(input.repoCwd);
    const normRepoCwd = normalizeWinPath(realRepoCwd);
    const { topLevel, commonDir } = await gitTopAndCommon(realRepoCwd, gitExe);
    const cwdRel = computeCwdRelFromRoots(topLevel, normRepoCwd);

    let baselineCommit: string;
    if (input.baselineCommit !== undefined) {
      const candidate = assertValidBaselineCommit(input.baselineCommit);
      const rev = await execGit(topLevel, ['rev-parse', '--verify', `${candidate}^{commit}`], {
        gitExe,
        timeoutMs: gitTimeoutMs,
      });
      if (!rev.ok || rev.stdout.trim().length === 0) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效基线提交：${candidate}`);
      }
      baselineCommit = rev.stdout.trim();
    } else {
      const rev = await execGit(topLevel, ['rev-parse', '--verify', 'HEAD'], {
        gitExe,
        timeoutMs: gitTimeoutMs,
      });
      if (!rev.ok || rev.stdout.trim().length === 0) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `无法解析仓库 HEAD：${rev.stderr.trim()}`);
      }
      baselineCommit = rev.stdout.trim();
    }

    if (cwdRel !== '.') {
      const checkSub = await execGit(
        topLevel,
        ['cat-file', '-t', `${baselineCommit}:${cwdRel}`],
        { gitExe, timeoutMs: gitTimeoutMs },
      );
      if (!checkSub.ok || checkSub.stdout.trim() !== 'tree') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `基线提交 ${baselineCommit} 中的 ${cwdRel} 不存在或不是目录（tree）。`,
        );
      }
    }

    fs.mkdirSync(baseTempDir, { recursive: true });
    const slug = (input.nameHint ?? crypto.randomBytes(6).toString('hex')).replace(/[^A-Za-z0-9._-]/g, '-');
    const targetPath = input.worktreeDir ?? path.join(baseTempDir, `wt-${slug}`);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    const addRes = await execGit(
      topLevel,
      ['worktree', 'add', '--detach', targetPath, baselineCommit],
      { gitExe, timeoutMs: gitTimeoutMs },
    );
    if (!addRes.ok) {
      throw new ContractError(
        ERROR_CODES.INTERNAL_ERROR,
        `git worktree add 失败：${addRes.stderr.trim() || addRes.stdout.trim()}`,
      );
    }

    const realWtPath = normalizeWinPath(realpathSafe(targetPath));
    const wtCwd = cwdRel === '.' ? realWtPath : normalizeWinPath(path.join(realWtPath, cwdRel));

    return {
      attached: true,
      preverified: true,
      kind: 'worktree',
      worktreePath: realWtPath,
      worktreeCwd: wtCwd,
      cwdRel,
      checkoutRoot: realWtPath,
      checkoutKey: `git:${foldPathKey(realWtPath, platform)}`,
      repoKey: `git:${foldPathKey(commonDir, platform)}`,
      scope: input.scope ? [...input.scope] : [],
      dirtyScopedFiles: [],
      baseline: { commitRef: baselineCommit },
    };
  };

  /**
   * 原树重挂校验（纯只读，严禁执行 add/reset/clean）：
   * - 双向校验 .git 文件/目录、gitdir 指针、<common>/worktrees/<admin>、commondir 与反向 gitdir；
   * - 校验 cwdRel 位于树内且存在目录、baselineCommit 合法且不重选 HEAD。
   */
  const attachExistingWorktree = async (
    input: AttachExistingWorktreeInput,
  ): Promise<WorktreeAttachment> => {
    const gitExe = getGitExe(input.gitExe);
    if (!fs.existsSync(input.worktreePath) || !fs.statSync(input.worktreePath).isDirectory()) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `待重挂工作树目录不存在：${input.worktreePath}`);
    }

    const realWtPath = normalizeWinPath(realpathSafe(input.worktreePath));
    const cwdRel = normalizeCwdRel(input.cwdRel);
    const baselineCommit =
      input.baselineCommit !== undefined && input.baselineCommit !== null && input.baselineCommit !== ''
        ? assertValidBaselineCommit(input.baselineCommit)
        : null;

    const candidateCwd =
      cwdRel === '.' ? realWtPath : normalizeWinPath(path.join(realWtPath, cwdRel));
    if (!isWithinRootWin(candidateCwd, realWtPath)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `cwdRel 逃逸出工作树目录：${cwdRel}`);
    }
    if (!fs.existsSync(candidateCwd) || !fs.statSync(candidateCwd).isDirectory()) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `工作树子目录不存在：${candidateCwd}`);
    }
    const realWtCwd = normalizeWinPath(realpathSafe(candidateCwd));
    if (!isWithinRootWin(realWtCwd, realWtPath)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `工作树子目录经符号链接逃逸：${cwdRel}`);
    }

    const dotGitPath = path.join(realWtPath, '.git');
    if (!fs.existsSync(dotGitPath)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `工作树缺少 .git 标识：${realWtPath}`);
    }
    const dotGitStat = fs.lstatSync(dotGitPath);
    const { topLevel, commonDir } = await gitTopAndCommon(realWtPath, gitExe);
    if (foldPathKey(topLevel, platform) !== foldPathKey(realWtPath, platform)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `工作树目录与 Git 顶层不一致（expected=${realWtPath}, actual=${topLevel}）。`,
      );
    }

    let kind: 'worktree' | 'direct';
    if (dotGitStat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (!match) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `工作树 .git 文件缺少 gitdir 指针：${dotGitPath}`);
      }
      const rawGitDir = match[1]!.trim();
      const absGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(realWtPath, rawGitDir);
      const realGitDir = normalizeWinPath(realpathSafe(absGitDir));
      const worktreesAdminRoot = normalizeWinPath(path.join(commonDir, 'worktrees'));
      if (!isWithinRootWin(realGitDir, worktreesAdminRoot) || foldPathKey(realGitDir, platform) === foldPathKey(worktreesAdminRoot, platform)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `工作树 gitdir 未归属 <common>/worktrees/<admin>：${realGitDir}`,
        );
      }

      const commondirFile = path.join(realGitDir, 'commondir');
      if (!fs.existsSync(commondirFile)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `工作树管理目录缺少 commondir：${realGitDir}`);
      }
      const rawCommonRef = fs.readFileSync(commondirFile, 'utf8').trim();
      const resolvedCommonRef = normalizeWinPath(
        realpathSafe(path.isAbsolute(rawCommonRef) ? rawCommonRef : path.resolve(realGitDir, rawCommonRef)),
      );
      if (foldPathKey(resolvedCommonRef, platform) !== foldPathKey(commonDir, platform)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, '工作树 commondir 指向与仓库 commonDir 不一致。');
      }

      const backGitDirFile = path.join(realGitDir, 'gitdir');
      if (!fs.existsSync(backGitDirFile)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `工作树管理目录缺少反向 gitdir：${realGitDir}`);
      }
      const rawBack = fs.readFileSync(backGitDirFile, 'utf8').trim();
      const resolvedBack = normalizeWinPath(
        realpathSafe(path.isAbsolute(rawBack) ? rawBack : path.resolve(realGitDir, rawBack)),
      );
      const expectedDotGit = normalizeWinPath(realpathSafe(dotGitPath));
      if (foldPathKey(resolvedBack, platform) !== foldPathKey(expectedDotGit, platform)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `工作树反向 gitdir 未指回本树 .git（expected=${expectedDotGit}, actual=${resolvedBack}）。`,
        );
      }
      kind = 'worktree';
    } else if (dotGitStat.isDirectory()) {
      kind = 'direct';
    } else {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法 .git 条目类型：${dotGitPath}`);
    }

    if (input.expectedCheckoutRoot) {
      const realExpected = normalizeWinPath(realpathSafe(input.expectedCheckoutRoot));
      const expectedInfo = await gitTopAndCommon(realExpected, gitExe);
      if (foldPathKey(expectedInfo.topLevel, platform) !== foldPathKey(realExpected, platform)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `expectedCheckoutRoot 必须是 Git 检出顶层目录（expected=${expectedInfo.topLevel}, actual=${realExpected}）。`,
        );
      }
      if (foldPathKey(expectedInfo.commonDir, platform) !== foldPathKey(commonDir, platform)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          '重挂工作树与 expectedCheckoutRoot 不属于同一 Git 仓库（commonDir 不一致）。',
        );
      }
      if (kind === 'direct' && foldPathKey(realExpected, platform) !== foldPathKey(realWtPath, platform)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          '主检出重挂目录与 expectedCheckoutRoot 不一致。',
        );
      }
    }

    return {
      attached: true,
      preverified: true,
      kind,
      worktreePath: realWtPath,
      worktreeCwd: realWtCwd,
      cwdRel,
      checkoutRoot: realWtPath,
      checkoutKey: `git:${foldPathKey(realWtPath, platform)}`,
      repoKey: `git:${foldPathKey(commonDir, platform)}`,
      scope: input.scope ? [...input.scope] : [],
      dirtyScopedFiles: [],
      baseline: { commitRef: baselineCommit },
    };
  };

  const inspectChanges = async (input: InspectChangesInput): Promise<InspectChangesResult> => {
    const gitExe = getGitExe(input.gitExe);
    const baselineCommit = assertValidBaselineCommit(input.baselineCommit);
    const cwdRel = normalizeCwdRel(input.cwdRel);
    const rawScope = input.scope ? [...input.scope] : [];
    const checkoutScopes = translateScopeToCheckout(rawScope, cwdRel);
    const realWtPath = realpathSafe(input.worktreePath);

    const [nameStatusRes, lsFilesRes] = await Promise.all([
      execGit(
        realWtPath,
        [
          '-c',
          'core.quotepath=false',
          '-c',
          'color.ui=never',
          '-c',
          'color.diff=never',
          '-c',
          'diff.noprefix=false',
          '-c',
          'diff.mnemonicPrefix=false',
          'diff',
          '--no-color',
          '--name-status',
          '-z',
          baselineCommit,
        ],
        { gitExe, timeoutMs: gitTimeoutMs },
      ),
      execGit(
        realWtPath,
        ['-c', 'core.quotepath=false', '-c', 'color.ui=never', 'ls-files', '--others', '--exclude-standard', '-z'],
        { gitExe, timeoutMs: gitTimeoutMs },
      ),
    ]);

    if (!nameStatusRes.ok) {
      throw new ContractError(
        ERROR_CODES.INTERNAL_ERROR,
        `git diff --name-status 失败：${nameStatusRes.stderr.trim()}`,
      );
    }
    if (!lsFilesRes.ok) {
      throw new ContractError(
        ERROR_CODES.INTERNAL_ERROR,
        `git ls-files --others 失败：${lsFilesRes.stderr.trim()}`,
      );
    }

    const nameStatus = parseGitNameStatusZ(nameStatusRes.stdout);
    const untracked = parseGitLsFilesZ(lsFilesRes.stdout);
    const untrackedSet = new Set(untracked);
    const classified = classifyWorktreeChanges({
      nameStatus,
      untracked,
      checkoutScopes,
      platform,
    });

    let rawDiff = '';
    if (checkoutScopes.length > 0) {
      const trackedInScope = [
        ...classified.changed,
        ...classified.deleted,
        ...classified.added.filter((p) => !untrackedSet.has(p)),
      ];
      if (trackedInScope.length > 0) {
        const diffRes = await execGit(
          realWtPath,
          [
            '-c',
            'core.quotepath=false',
            '-c',
            'color.ui=never',
            '-c',
            'color.diff=never',
            '-c',
            'diff.noprefix=false',
            '-c',
            'diff.mnemonicPrefix=false',
            '--literal-pathspecs',
            'diff',
            '--no-color',
            '--no-renames',
            baselineCommit,
            '--',
            ...trackedInScope,
          ],
          { gitExe, timeoutMs: gitTimeoutMs },
        );
        if (!diffRes.ok) {
          throw new ContractError(ERROR_CODES.INTERNAL_ERROR, `git diff 失败：${diffRes.stderr.trim()}`);
        }
        rawDiff = diffRes.stdout;
      }
    } else {
      const diffRes = await execGit(
        realWtPath,
        [
          '-c',
          'core.quotepath=false',
          '-c',
          'color.ui=never',
          '-c',
          'color.diff=never',
          '-c',
          'diff.noprefix=false',
          '-c',
          'diff.mnemonicPrefix=false',
          'diff',
          '--no-color',
          '--no-renames',
          baselineCommit,
        ],
        { gitExe, timeoutMs: gitTimeoutMs },
      );
      if (!diffRes.ok) {
        throw new ContractError(ERROR_CODES.INTERNAL_ERROR, `git diff 失败：${diffRes.stderr.trim()}`);
      }
      rawDiff = diffRes.stdout;
    }

    const filtered = filterUnifiedDiffByScope(rawDiff, checkoutScopes, platform);
    const mergedGaps = mergeScopeGaps(classified.scopeGaps, filtered.scopeGaps);
    const truncatedRes = truncateUtf8Safe(filtered.diffText, maxDiffBytes);
    const finalDiffText = truncatedRes.truncated
      ? `${truncatedRes.text}\n\n# [diff truncated at ${maxDiffBytes} bytes; original ${truncatedRes.originalBytes} bytes]\n`
      : truncatedRes.text;

    return {
      scopeClipped: true,
      cwdRel,
      scope: rawScope,
      changed: classified.changed,
      added: classified.added,
      deleted: classified.deleted,
      outOfScope: classified.outOfScope,
      scopeGaps: mergedGaps,
      diffText: finalDiffText,
      diffTruncated: truncatedRes.truncated,
      diffMaxBytes: maxDiffBytes,
    };
  };

  const freezeDelivery = async (input: FreezeDeliveryInput): Promise<WorktreeFreezeResult> => {
    const runsDir = input.runsDir ?? defaultRunsDir;
    if (!runsDir) {
      throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, 'freezeDelivery 必须提供 runsDir。');
    }

    const cwdRel = normalizeCwdRel(input.cwdRel);
    const reqScope = input.scope ? [...input.scope] : [];
    const canReuseInspected =
      input.inspected?.scopeClipped === true &&
      input.inspected.cwdRel === cwdRel &&
      sameStringArray(input.inspected.scope, reqScope);

    const inspected = canReuseInspected
      ? input.inspected!
      : await inspectChanges({
          worktreePath: input.worktreePath,
          baselineCommit: input.baselineCommit,
          cwdRel,
          scope: reqScope,
          gitExe: input.gitExe,
        });

    const realWtPath = realpathSafe(input.worktreePath);
    const runDir = path.join(runsDir, input.runId);
    fs.mkdirSync(runDir, { recursive: true });

    const diffPath = path.join(runDir, 'diff.patch');
    writeAtomicFile(diffPath, inspected.diffText);

    let reportPath: string | undefined;
    if (typeof input.reportText === 'string' && input.reportText.length > 0) {
      reportPath = path.join(runDir, 'report.md');
      writeAtomicFile(reportPath, input.reportText);
    }

    // 冻结范围内新增普通文件（单文件 <= 1 MiB）
    const addedFiles: WorktreeAddedFileEntry[] = [];
    for (const relPath of inspected.added) {
      const absSrc = path.resolve(realWtPath, relPath);
      if (!isWithinRootWin(absSrc, realWtPath)) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absSrc);
      } catch {
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) continue;

      const rawBytes = fs.readFileSync(absSrc);
      const originalBytes = rawBytes.length;
      const truncated = originalBytes > MAX_FROZEN_ADDED_FILE_BYTES;
      const toWrite = truncated ? rawBytes.subarray(0, MAX_FROZEN_ADDED_FILE_BYTES) : rawBytes;
      const frozenPath = path.join(runDir, 'added', ...relPath.split('/'));
      writeAtomicFile(frozenPath, toWrite);
      addedFiles.push({
        path: relPath,
        frozenPath,
        truncated,
        bytes: originalBytes,
      });
    }

    // 冻结 before 图片与范围内新增/修改 after PNG/JPEG 图片（各最多 4 张、每张 <= 5 MiB）
    const beforeImages: FrozenImageEvidence[] = [];
    for (let i = 0; i < Math.min(MAX_IMAGE_ATTACHMENTS, input.beforeImages?.length ?? 0); i += 1) {
      const img = input.beforeImages![i]!;
      if (!img.data || img.data.length === 0 || img.data.length > MAX_SINGLE_IMAGE_BYTES) continue;
      const ext = img.mimeType === 'image/png' ? 'png' : 'jpg';
      const frozenPath = path.join(runDir, 'images', `before-${i + 1}.${ext}`);
      writeAtomicFile(frozenPath, img.data);
      beforeImages.push({
        assetId: img.assetId,
        mimeType: img.mimeType,
        path: img.path,
        frozenPath,
        bytes: img.bytes,
        role: 'before',
      });
    }

    const afterImages: FrozenImageEvidence[] = [];
    const afterCandidates = [...inspected.added, ...inspected.changed];
    for (const relPath of afterCandidates) {
      if (afterImages.length >= MAX_IMAGE_ATTACHMENTS) break;
      const absSrc = path.resolve(realWtPath, relPath);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absSrc);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size <= 0 || st.size > MAX_SINGLE_IMAGE_BYTES) continue;
      const buf = fs.readFileSync(absSrc);
      const mime = detectImageMimeFromMagic(buf);
      if (!mime) continue;
      const ext = mime === 'image/png' ? 'png' : 'jpg';
      const idx = afterImages.length + 1;
      const frozenPath = path.join(runDir, 'images', `after-${idx}.${ext}`);
      writeAtomicFile(frozenPath, buf);
      afterImages.push({
        assetId: `after-${idx}`,
        mimeType: mime,
        path: relPath,
        frozenPath,
        bytes: buf.length,
        role: 'after',
      });
    }

    const manifest: WorktreeFilesManifest = {
      changed: inspected.changed,
      added: inspected.added,
      deleted: inspected.deleted,
      outOfScope: inspected.outOfScope,
      addedFiles,
      ...(reqScope.length > 0 ? { scope: reqScope } : {}),
      ...(inspected.scopeGaps.length > 0 ? { scopeGaps: inspected.scopeGaps } : {}),
      ...(inspected.diffTruncated
        ? { diffTruncated: true, diffMaxBytes: inspected.diffMaxBytes }
        : {}),
    };

    const filesPath = path.join(runDir, 'files.json');
    writeAtomicFile(filesPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const reviewBasis = buildFrozenReviewBasis({
      filesPath,
      diffPath,
      manifest,
      previousDelivery: input.previousDelivery,
    });

    return {
      runId: input.runId,
      runDir,
      filesPath,
      diffPath,
      ...(reportPath ? { reportPath } : {}),
      manifest,
      beforeImages,
      afterImages,
      reviewBasis,
    };
  };

  const removeWorktree = async (input: {
    readonly repoCwd: string;
    readonly worktreePath: string;
    readonly force?: boolean;
    readonly gitExe?: string;
  }): Promise<void> => {
    const gitExe = getGitExe(input.gitExe);
    const args = input.force
      ? ['worktree', 'remove', '--force', input.worktreePath]
      : ['worktree', 'remove', input.worktreePath];
    await execGit(input.repoCwd, args, { gitExe, timeoutMs: gitTimeoutMs });
  };

  return {
    baseTempDir,
    createWorktree,
    attachExistingWorktree,
    inspectChanges,
    freezeDelivery,
    removeWorktree,
  };
}
