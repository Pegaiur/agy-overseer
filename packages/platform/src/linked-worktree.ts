// packages/platform/src/linked-worktree.ts — 纯同步只读 Git linked worktree 5 步文件系统指针核验（零 Git 子进程调用）

import fs from 'node:fs';
import path from 'node:path';
import { realpathSafe } from './layout.ts';
import { foldPathKey, isWithinRootWin, normalizeWinPath } from './path-lexical.ts';

export type LinkedWorktreePointerFailureCode =
  | 'missing_dir'
  | 'not_linked_dot_git'
  | 'invalid_gitdir_pointer'
  | 'missing_admin_dir'
  | 'missing_commondir'
  | 'invalid_commondir'
  | 'common_dir_mismatch'
  | 'admin_outside_worktrees'
  | 'missing_back_gitdir'
  | 'back_gitdir_mismatch';

export type LinkedWorktreePointerInspection =
  | {
      readonly ok: true;
      readonly worktreePath: string;
      readonly dotGitPath: string;
      readonly adminDir: string;
      readonly commonDir: string;
    }
  | {
      readonly ok: false;
      readonly code: LinkedWorktreePointerFailureCode;
      readonly message: string;
    };

export interface InspectLinkedWorktreeOptions {
  readonly platform?: NodeJS.Platform;
  /** 可选期望仓库 commonDir；若提供则要求 commondir 与其严格一致。 */
  readonly expectedCommonDir?: string | null;
}

/**
 * 纯同步只读核验 Git linked worktree 五步文件系统指针闭环（严禁拉起任何外部进程）：
 * 1. 目标目录存在；
 * 2. `.git` 为普通文件且含 `gitdir: <adminDir>`；
 * 3. `<adminDir>` 目录存在且含 `commondir` 指向真实目录（若提供 expectedCommonDir 则强校验一致）；
 * 4. `<adminDir>` 严格位于 `<commonDir>/worktrees/<admin>` 之下（不含 `worktrees` 目录本身）；
 * 5. `<adminDir>/gitdir` 反向指针严格指回本树 `.git` 文件。
 */
export function inspectLinkedWorktreePointersSync(
  worktreePath: string,
  options: InspectLinkedWorktreeOptions = {},
): LinkedWorktreePointerInspection {
  const platform = options.platform ?? process.platform;
  const resolved = realpathSafe(worktreePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return {
      ok: false,
      code: 'missing_dir',
      message: `工作树目录不存在或不是目录：${worktreePath}`,
    };
  }

  const dotGitPath = path.join(resolved, '.git');
  if (!fs.existsSync(dotGitPath) || !fs.lstatSync(dotGitPath).isFile()) {
    return {
      ok: false,
      code: 'not_linked_dot_git',
      message: `工作树缺少普通文件形态的 linked .git 指针：${dotGitPath}`,
    };
  }

  const dotGitText = fs.readFileSync(dotGitPath, 'utf8').trim();
  const match = /^gitdir:\s*(.+)$/i.exec(dotGitText);
  if (!match) {
    return {
      ok: false,
      code: 'invalid_gitdir_pointer',
      message: `工作树 .git 文件缺少 gitdir 指针：${dotGitPath}`,
    };
  }

  const rawGitDir = match[1]!.trim();
  const absGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(resolved, rawGitDir);
  if (!fs.existsSync(absGitDir) || !fs.statSync(absGitDir).isDirectory()) {
    return {
      ok: false,
      code: 'missing_admin_dir',
      message: `工作树管理目录不存在：${absGitDir}`,
    };
  }
  const realAdminDir = realpathSafe(absGitDir);
  const normAdminDir = normalizeWinPath(realAdminDir);

  const commondirFile = path.join(realAdminDir, 'commondir');
  if (!fs.existsSync(commondirFile)) {
    return {
      ok: false,
      code: 'missing_commondir',
      message: `工作树管理目录缺少 commondir：${normAdminDir}`,
    };
  }

  const rawCommon = fs.readFileSync(commondirFile, 'utf8').trim();
  const absCommon = path.isAbsolute(rawCommon)
    ? rawCommon
    : path.resolve(realAdminDir, rawCommon);
  if (!fs.existsSync(absCommon) || !fs.statSync(absCommon).isDirectory()) {
    return {
      ok: false,
      code: 'invalid_commondir',
      message: `工作树 commondir 指向不存在或不是目录：${absCommon}`,
    };
  }
  const realCommon = realpathSafe(absCommon);
  const normCommon = normalizeWinPath(realCommon);

  if (typeof options.expectedCommonDir === 'string' && options.expectedCommonDir.trim().length > 0) {
    const normExpectedCommon = normalizeWinPath(realpathSafe(options.expectedCommonDir.trim()));
    if (foldPathKey(normCommon, platform) !== foldPathKey(normExpectedCommon, platform)) {
      return {
        ok: false,
        code: 'common_dir_mismatch',
        message: '工作树 commondir 指向与仓库 commonDir 不一致。',
      };
    }
  }

  const worktreesAdminRoot = normalizeWinPath(realpathSafe(path.join(realCommon, 'worktrees')));
  if (
    !isWithinRootWin(normAdminDir, worktreesAdminRoot) ||
    foldPathKey(normAdminDir, platform) === foldPathKey(worktreesAdminRoot, platform)
  ) {
    return {
      ok: false,
      code: 'admin_outside_worktrees',
      message: `工作树 gitdir 未归属 <common>/worktrees/<admin>：${normAdminDir}`,
    };
  }

  const backGitDirFile = path.join(realAdminDir, 'gitdir');
  if (!fs.existsSync(backGitDirFile)) {
    return {
      ok: false,
      code: 'missing_back_gitdir',
      message: `工作树管理目录缺少反向 gitdir：${normAdminDir}`,
    };
  }
  const rawBack = fs.readFileSync(backGitDirFile, 'utf8').trim();
  const absBack = path.isAbsolute(rawBack) ? rawBack : path.resolve(realAdminDir, rawBack);
  const normBack = normalizeWinPath(realpathSafe(absBack));
  const realDotGit = realpathSafe(dotGitPath);
  const normExpectedDotGit = normalizeWinPath(realDotGit);
  if (foldPathKey(normBack, platform) !== foldPathKey(normExpectedDotGit, platform)) {
    return {
      ok: false,
      code: 'back_gitdir_mismatch',
      message: `工作树反向 gitdir 未指回本树 .git（expected=${normExpectedDotGit}, actual=${normBack}）。`,
    };
  }

  return {
    ok: true,
    worktreePath: resolved,
    dotGitPath: realDotGit,
    adminDir: realAdminDir,
    commonDir: realCommon,
  };
}
