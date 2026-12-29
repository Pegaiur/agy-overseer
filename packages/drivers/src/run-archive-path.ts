// packages/drivers/src/run-archive-path.ts — 唯一 runId 归档目录锚定纯校验与读写分离 FS 包装

import fs from 'node:fs';
import path from 'node:path';
import { foldPathKey, isWithinRootWin, realpathSafe } from '@ovsr/platform';

const UNSAFE_RUN_ID_CHARS = /[\\/\x00-\x1f\x7f]/;

/** 校验 runId 为单段安全目录名（拒绝空白首尾、路径分隔符与控制字符 \x00-\x1f\x7f）。 */
export function isValidArchiveRunId(runId: unknown): runId is string {
  return (
    typeof runId === 'string' &&
    runId.length > 0 &&
    runId.trim() === runId &&
    runId !== '.' &&
    runId !== '..' &&
    !UNSAFE_RUN_ID_CHARS.test(runId)
  );
}

export type PureRunArchiveAnchorResult =
  | { readonly ok: true; readonly expectedRunDir: string }
  | { readonly ok: false; readonly code: 'invalid_run_id' | 'escape'; readonly message: string };

/**
 * 纯函数：基于已解析的 realRunsDir 校验 runId 并返回预期归档路径，零文件系统 I/O。
 */
export function checkRunArchiveAnchorPure(input: {
  readonly realRunsDir: string;
  readonly runId: unknown;
  readonly platform: NodeJS.Platform;
}): PureRunArchiveAnchorResult {
  if (!isValidArchiveRunId(input.runId)) {
    return {
      ok: false,
      code: 'invalid_run_id',
      message: `非法 runId：${JSON.stringify(input.runId)}`,
    };
  }
  const expectedRunDir = path.join(input.realRunsDir, input.runId);
  if (
    !isWithinRootWin(expectedRunDir, input.realRunsDir) ||
    foldPathKey(expectedRunDir, input.platform) === foldPathKey(input.realRunsDir, input.platform)
  ) {
    return {
      ok: false,
      code: 'escape',
      message: '归档目录超出 runsDir 边界。',
    };
  }
  return { ok: true, expectedRunDir };
}

export type FsRunArchiveAnchorResult =
  | { readonly ok: true; readonly realRunsDir: string; readonly expectedRunDir: string; readonly runDir: string }
  | { readonly ok: false; readonly code: 'invalid_run_id' | 'escape'; readonly message: string };

/** 只读锚定：绝不创建目录，拦截符号链接/Junction 逃逸。 */
export function resolveAnchoredRunArchiveDirReadOnly(
  runsDir: string,
  runId: string,
  platform: NodeJS.Platform = process.platform,
): FsRunArchiveAnchorResult {
  const realRunsDir = realpathSafe(runsDir);
  const pure = checkRunArchiveAnchorPure({ realRunsDir, runId, platform });
  if (!pure.ok) return pure;
  const { expectedRunDir } = pure;
  try {
    if (fs.lstatSync(expectedRunDir).isSymbolicLink()) {
      return {
        ok: false,
        code: 'escape',
        message: 'runDir 不得为符号链接或 Junction。',
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return {
        ok: false,
        code: 'escape',
        message: `无法核验 runDir 安全性：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const runDir = realpathSafe(expectedRunDir);
  if (
    !isWithinRootWin(runDir, realRunsDir) ||
    foldPathKey(runDir, platform) !== foldPathKey(expectedRunDir, platform) ||
    foldPathKey(runDir, platform) === foldPathKey(realRunsDir, platform)
  ) {
    return {
      ok: false,
      code: 'escape',
      message: '归档路径逃逸或指向非预期 Run 目录。',
    };
  }
  return { ok: true, realRunsDir, expectedRunDir, runDir };
}

/** 写路径锚定：校验通过后显式 mkdirSync 并二次核验真实路径。 */
export function ensureAnchoredRunArchiveDir(
  runsDir: string,
  runId: string,
  platform: NodeJS.Platform = process.platform,
): FsRunArchiveAnchorResult {
  const realRunsDir = realpathSafe(runsDir);
  const pure = checkRunArchiveAnchorPure({ realRunsDir, runId, platform });
  if (!pure.ok) return pure;
  const { expectedRunDir } = pure;
  try {
    if (fs.lstatSync(expectedRunDir).isSymbolicLink()) {
      return {
        ok: false,
        code: 'escape',
        message: '归档目录不得为符号链接或 Junction。',
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  fs.mkdirSync(expectedRunDir, { recursive: true });
  const runDir = realpathSafe(expectedRunDir);
  if (
    !isWithinRootWin(runDir, realRunsDir) ||
    foldPathKey(runDir, platform) !== foldPathKey(expectedRunDir, platform)
  ) {
    return {
      ok: false,
      code: 'escape',
      message: '归档目录真实路径偏离预期边界。',
    };
  }
  return { ok: true, realRunsDir, expectedRunDir, runDir };
}
