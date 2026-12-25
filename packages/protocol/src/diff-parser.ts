// packages/protocol/src/diff-parser.ts — 纯字符串 Git Unified Diff 分文件结构化解析（零 Buffer、零 node:*、零 DOM）

import {
  extractDiffSectionPaths,
  parseDiffGitHeaderPaths,
  parseUnifiedMinusPlusPath,
  resolveUnifiedDiffSectionPaths,
  stripDiffPathPrefix,
  stripTrailingCr,
  unquoteGitPath,
  type DiffSectionPathPair,
  type ResolvedDiffSectionPaths,
} from './diff-path.ts';

export {
  extractDiffSectionPaths,
  parseDiffGitHeaderPaths,
  parseUnifiedMinusPlusPath,
  resolveUnifiedDiffSectionPaths,
  stripDiffPathPrefix,
  unquoteGitPath,
  type DiffSectionPathPair,
  type ResolvedDiffSectionPaths,
};

export const DEFAULT_DIFF_MAX_FILES = 200 as const;
export const DEFAULT_DIFF_MAX_LINES = 8_000 as const;

const MAX_META_LINES_PER_FILE = 64;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$/;
const SOURCE_TRUNCATED_MARKER_RE = /^#\s*\[diff truncated at \d+ bytes/i;

export interface ParseUnifiedDiffOptions {
  readonly maxFiles?: number;
  readonly maxLines?: number;
  /** 调用方已知底层切片仍有后续字节未加载（如 BoardArtifactSlice.hasMore），用于精准识别 32 KiB 切片落在超长行中段的截断。 */
  readonly hasMore?: boolean;
}

export type UnifiedDiffFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied';

export type UnifiedDiffLineKind = 'add' | 'del' | 'context' | 'meta';

export interface UnifiedDiffLine {
  readonly kind: UnifiedDiffLineKind;
  readonly text: string;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
}

export interface UnifiedDiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly sectionHeading: string;
  readonly lines: readonly UnifiedDiffLine[];
  readonly incomplete: boolean;
}

export interface UnifiedDiffFile {
  readonly oldPath: string;
  readonly newPath: string;
  readonly displayPath: string;
  readonly status: UnifiedDiffFileStatus;
  readonly isBinary: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly metaLines: readonly string[];
  readonly hunks: readonly UnifiedDiffHunk[];
  readonly incompleteTail: boolean;
}

export interface ParsedUnifiedDiff {
  readonly files: readonly UnifiedDiffFile[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly truncated: boolean;
  readonly truncatedReason: 'max_files' | 'max_lines' | 'source_marker' | 'slice_has_more' | null;
  readonly incompleteTail: boolean;
  readonly omittedFileCount: number;
  readonly omittedLineCount: number;
}

interface MutableHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  sectionHeading: string;
  lines: UnifiedDiffLine[];
  oldLine: number;
  newLine: number;
  seenOld: number;
  seenNew: number;
  incomplete: boolean;
}

interface MutableFile {
  oldPath: string;
  newPath: string;
  headerParsed: boolean;
  status: UnifiedDiffFileStatus;
  statusExplicit: boolean;
  isBinary: boolean;
  hasModeChange: boolean;
  sawMinusHeader: boolean;
  sawPlusHeader: boolean;
  minusPath: string | null;
  plusPath: string | null;
  renameFrom: string | null;
  renameTo: string | null;
  copyFrom: string | null;
  copyTo: string | null;
  additions: number;
  deletions: number;
  metaLines: string[];
  hunks: MutableHunk[];
  incompleteTail: boolean;
}

function createMutableHunk(match: RegExpExecArray, header: string): MutableHunk {
  const oldStart = Number.parseInt(match[1]!, 10);
  const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
  const newStart = Number.parseInt(match[3]!, 10);
  const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
  return {
    header,
    oldStart,
    oldCount,
    newStart,
    newCount,
    sectionHeading: (match[5] ?? '').trim(),
    lines: [],
    oldLine: oldStart,
    newLine: newStart,
    seenOld: 0,
    seenNew: 0,
    incomplete: false,
  };
}

function createMutableFile(headerLine: string | null): MutableFile {
  const parsed = headerLine ? parseDiffGitHeaderPaths(headerLine) : null;
  let fallbackPath = '';
  if (!parsed && headerLine && headerLine.startsWith('diff --git ')) {
    const rest = stripTrailingCr(headerLine.slice('diff --git '.length));
    const token = rest.split(' ')[0] ?? '';
    fallbackPath = token.length > 0 ? stripDiffPathPrefix(token, 'a') : '';
  }
  return {
    oldPath: parsed?.oldPath ?? fallbackPath,
    newPath: parsed?.newPath ?? fallbackPath,
    headerParsed: parsed !== null,
    status: 'modified',
    statusExplicit: false,
    isBinary: false,
    hasModeChange: false,
    sawMinusHeader: false,
    sawPlusHeader: false,
    minusPath: null,
    plusPath: null,
    renameFrom: null,
    renameTo: null,
    copyFrom: null,
    copyTo: null,
    additions: 0,
    deletions: 0,
    metaLines: [],
    hunks: [],
    incompleteTail: headerLine !== null && parsed === null,
  };
}

function finalizeHunk(hunk: MutableHunk): UnifiedDiffHunk {
  const incomplete = hunk.incomplete || hunk.seenOld < hunk.oldCount || hunk.seenNew < hunk.newCount;
  return {
    header: hunk.header,
    oldStart: hunk.oldStart,
    oldCount: hunk.oldCount,
    newStart: hunk.newStart,
    newCount: hunk.newCount,
    sectionHeading: hunk.sectionHeading,
    lines: hunk.lines,
    incomplete,
  };
}

function finalizeFile(file: MutableFile, isLastFile: boolean): UnifiedDiffFile {
  let oldPath = file.oldPath;
  let newPath = file.newPath;
  let status = file.status;

  if (file.renameFrom && file.renameTo) {
    oldPath = file.renameFrom;
    newPath = file.renameTo;
    status = 'renamed';
  } else if (file.copyFrom && file.copyTo) {
    oldPath = file.copyFrom;
    newPath = file.copyTo;
    status = 'copied';
  } else if (file.minusPath || file.plusPath) {
    const sameNonRename =
      (file.minusPath !== null && file.plusPath !== null && file.minusPath === file.plusPath) ||
      (file.minusPath === null && file.plusPath !== null) ||
      (file.minusPath !== null && file.plusPath === null);
    if (sameNonRename || !file.headerParsed) {
      const fallback = file.plusPath ?? file.minusPath!;
      oldPath = file.minusPath ?? fallback;
      newPath = file.plusPath ?? fallback;
    }
  }

  const finalizedHunks = file.hunks.map(finalizeHunk);
  let incompleteTail = file.incompleteTail;

  if (finalizedHunks.length > 0 && finalizedHunks[finalizedHunks.length - 1]!.incomplete) {
    incompleteTail = true;
  } else if (finalizedHunks.length === 0) {
    if (file.sawMinusHeader && !file.sawPlusHeader) {
      incompleteTail = true;
    } else if (
      isLastFile &&
      !file.isBinary &&
      !file.hasModeChange &&
      status !== 'added' &&
      status !== 'deleted' &&
      status !== 'renamed' &&
      status !== 'copied'
    ) {
      incompleteTail = true;
    }
  }

  const displayPath = status === 'deleted' ? oldPath || newPath : newPath || oldPath;
  return {
    oldPath,
    newPath,
    displayPath,
    status,
    isBinary: file.isBinary,
    additions: file.additions,
    deletions: file.deletions,
    metaLines: file.metaLines,
    hunks: finalizedHunks,
    incompleteTail,
  };
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.floor(raw));
}

function isFileMetaPrefix(line: string): boolean {
  return (
    line.startsWith('index ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('copy from ') ||
    line.startsWith('copy to ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('dissimilarity index ') ||
    line.startsWith('Binary files ') ||
    line.startsWith('GIT binary patch')
  );
}

/**
 * 纯字符串分文件结构化解析 Git Unified Diff：
 * - 支持多文件、空格/C-escape 引号/Unicode 路径、new/deleted/rename/copy/binary、hunk 统计；
 * - 优雅处理 32 KiB 切片半行/未闭合 hunk 与源截断标记（绝不抛异常）；
 * - 提供 maxFiles / maxLines 有界保护防止超大 Diff 卡死浏览器。
 */
export function parseUnifiedDiff(
  rawText: string,
  options: ParseUnifiedDiffOptions = {},
): ParsedUnifiedDiff {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    const sliceMore = options.hasMore === true;
    return {
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: sliceMore,
      truncatedReason: sliceMore ? 'slice_has_more' : null,
      incompleteTail: sliceMore,
      omittedFileCount: 0,
      omittedLineCount: 0,
    };
  }

  const maxFiles = normalizeLimit(options.maxFiles, DEFAULT_DIFF_MAX_FILES);
  const maxLines = normalizeLimit(options.maxLines, DEFAULT_DIFF_MAX_LINES);
  const hasTrailingNewline = rawText.endsWith('\n');
  const trimmedTrailingLf = hasTrailingNewline ? rawText.slice(0, -1) : rawText;
  const rawLines = trimmedTrailingLf.split('\n');

  const mutableFiles: MutableFile[] = [];
  let currentFile: MutableFile | null = null;
  let currentHunk: MutableHunk | null = null;
  let totalAdditions = 0;
  let totalDeletions = 0;
  let emittedHunkLines = 0;
  let truncated = false;
  let truncatedReason: ParsedUnifiedDiff['truncatedReason'] = null;
  let incompleteTail = false;
  let omittedFileCount = 0;
  let omittedLineCount = 0;
  let stoppedByCap = false;

  const pushMeta = (file: MutableFile, line: string): void => {
    if (file.metaLines.length < MAX_META_LINES_PER_FILE) {
      file.metaLines.push(line);
    }
  };

  const countRemainingSkipped = (startIdx: number, includeCurrentFileStart: boolean): void => {
    let inSkippedHunk = currentHunk !== null && !includeCurrentFileStart;
    for (let j = startIdx; j < rawLines.length; j += 1) {
      const l = stripTrailingCr(rawLines[j]!);
      if (l.startsWith('diff --git ')) {
        omittedFileCount += 1;
        inSkippedHunk = false;
      } else if (l.startsWith('@@ ')) {
        inSkippedHunk = true;
      } else if (inSkippedHunk && !SOURCE_TRUNCATED_MARKER_RE.test(l)) {
        if (l.startsWith('+') || l.startsWith('-') || l.startsWith(' ') || l.startsWith('\\')) {
          omittedLineCount += 1;
        }
      }
    }
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = stripTrailingCr(rawLines[i]!);
    const isLastRawLine = i === rawLines.length - 1;

    if (SOURCE_TRUNCATED_MARKER_RE.test(line)) {
      if (!truncated) {
        truncated = true;
        truncatedReason = 'source_marker';
      }
      incompleteTail = true;
      if (currentFile) currentFile.incompleteTail = true;
      if (
        currentHunk &&
        (currentHunk.seenOld < currentHunk.oldCount || currentHunk.seenNew < currentHunk.newCount)
      ) {
        currentHunk.incomplete = true;
      }
      break;
    }

    if (line.startsWith('diff --git ')) {
      if (emittedHunkLines >= maxLines && mutableFiles.length > 0) {
        truncated = true;
        truncatedReason = 'max_lines';
        stoppedByCap = true;
        incompleteTail = true;
        countRemainingSkipped(i, true);
        break;
      }
      if (mutableFiles.length >= maxFiles) {
        truncated = true;
        truncatedReason = 'max_files';
        stoppedByCap = true;
        countRemainingSkipped(i, true);
        break;
      }
      currentFile = createMutableFile(line);
      mutableFiles.push(currentFile);
      currentHunk = null;
      continue;
    }

    // 兼容不含 diff --git 头的裸 unified diff 片段（--- a/...）
    if (currentFile === null) {
      if (line.startsWith('--- ')) {
        if (mutableFiles.length >= maxFiles) {
          truncated = true;
          truncatedReason = 'max_files';
          stoppedByCap = true;
          omittedFileCount += 1;
          countRemainingSkipped(i + 1, false);
          break;
        }
        currentFile = createMutableFile(null);
        currentFile.sawMinusHeader = true;
        currentFile.minusPath = parseUnifiedMinusPlusPath(line, 'a');
        if (stripTrailingCr(line.slice(4)).replace(/\t.*$/, '') === '/dev/null') {
          currentFile.status = 'added';
          currentFile.statusExplicit = true;
        }
        mutableFiles.push(currentFile);
        currentHunk = null;
      } else if (isLastRawLine && !hasTrailingNewline && line.startsWith('diff ')) {
        incompleteTail = true;
      }
      continue;
    }

    // 在文件头部元信息阶段（尚未进入 hunk）
    if (currentHunk === null) {
      if (line.startsWith('@@')) {
        const match = HUNK_HEADER_RE.exec(line);
        if (!match) {
          pushMeta(currentFile, line);
          currentFile.incompleteTail = true;
          incompleteTail = true;
          continue;
        }
        currentHunk = createMutableHunk(match, line);
        currentFile.hunks.push(currentHunk);
        continue;
      }

      if (line.startsWith('new file mode ')) {
        currentFile.status = 'added';
        currentFile.statusExplicit = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('deleted file mode ')) {
        currentFile.status = 'deleted';
        currentFile.statusExplicit = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
        currentFile.hasModeChange = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('rename from ')) {
        currentFile.renameFrom = unquoteGitPath(line.slice(12));
        currentFile.status = 'renamed';
        currentFile.statusExplicit = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('rename to ')) {
        currentFile.renameTo = unquoteGitPath(line.slice(10));
        currentFile.status = 'renamed';
        currentFile.statusExplicit = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('copy from ')) {
        currentFile.copyFrom = unquoteGitPath(line.slice(10));
        currentFile.status = 'copied';
        currentFile.statusExplicit = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('copy to ')) {
        currentFile.copyTo = unquoteGitPath(line.slice(8));
        currentFile.status = 'copied';
        currentFile.statusExplicit = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        currentFile.isBinary = true;
        pushMeta(currentFile, line);
      } else if (line.startsWith('--- ')) {
        currentFile.sawMinusHeader = true;
        const rawTarget = stripTrailingCr(line.slice(4)).replace(/\t.*$/, '');
        if (rawTarget === '/dev/null' && !currentFile.statusExplicit) {
          currentFile.status = 'added';
          currentFile.statusExplicit = true;
        }
        currentFile.minusPath = parseUnifiedMinusPlusPath(line, 'a');
      } else if (line.startsWith('+++ ')) {
        currentFile.sawPlusHeader = true;
        const rawTarget = stripTrailingCr(line.slice(4)).replace(/\t.*$/, '');
        if (rawTarget === '/dev/null' && !currentFile.statusExplicit) {
          currentFile.status = 'deleted';
          currentFile.statusExplicit = true;
        }
        currentFile.plusPath = parseUnifiedMinusPlusPath(line, 'b');
      } else if (isFileMetaPrefix(line)) {
        pushMeta(currentFile, line);
      } else if (line.length > 0 && !currentFile.isBinary) {
        pushMeta(currentFile, line);
        if (isLastRawLine && !hasTrailingNewline) {
          currentFile.incompleteTail = true;
          incompleteTail = true;
        }
      }
      continue;
    }

    // 处于 hunk 内：优先识别新 hunk 头
    if (line.startsWith('@@')) {
      const match = HUNK_HEADER_RE.exec(line);
      if (match) {
        currentHunk = createMutableHunk(match, line);
        currentFile.hunks.push(currentHunk);
        continue;
      }
      currentHunk.incomplete = true;
      currentFile.incompleteTail = true;
      incompleteTail = true;
      pushMeta(currentFile, line);
      continue;
    }

    const hunkSatisfied =
      currentHunk.seenOld >= currentHunk.oldCount && currentHunk.seenNew >= currentHunk.newCount;

    if (line === '') {
      if (hunkSatisfied) continue;
      const nextLine = i + 1 < rawLines.length ? stripTrailingCr(rawLines[i + 1]!) : '';
      if (SOURCE_TRUNCATED_MARKER_RE.test(nextLine)) continue;
    }

    if (emittedHunkLines >= maxLines) {
      truncated = true;
      truncatedReason = 'max_lines';
      stoppedByCap = true;
      if (!hunkSatisfied) currentHunk.incomplete = true;
      currentFile.incompleteTail = true;
      incompleteTail = true;
      countRemainingSkipped(i, false);
      break;
    }

    const prefix = line[0];
    if (prefix === '+') {
      currentHunk.lines.push({
        kind: 'add',
        text: line.slice(1),
        oldLineNumber: null,
        newLineNumber: currentHunk.newLine,
      });
      currentHunk.newLine += 1;
      currentHunk.seenNew += 1;
      currentFile.additions += 1;
      totalAdditions += 1;
      emittedHunkLines += 1;
    } else if (prefix === '-') {
      currentHunk.lines.push({
        kind: 'del',
        text: line.slice(1),
        oldLineNumber: currentHunk.oldLine,
        newLineNumber: null,
      });
      currentHunk.oldLine += 1;
      currentHunk.seenOld += 1;
      currentFile.deletions += 1;
      totalDeletions += 1;
      emittedHunkLines += 1;
    } else if (prefix === ' ') {
      currentHunk.lines.push({
        kind: 'context',
        text: line.slice(1),
        oldLineNumber: currentHunk.oldLine,
        newLineNumber: currentHunk.newLine,
      });
      currentHunk.oldLine += 1;
      currentHunk.newLine += 1;
      currentHunk.seenOld += 1;
      currentHunk.seenNew += 1;
      emittedHunkLines += 1;
    } else if (prefix === '\\') {
      currentHunk.lines.push({
        kind: 'meta',
        text: line,
        oldLineNumber: null,
        newLineNumber: null,
      });
      emittedHunkLines += 1;
    } else if (line === '' && !hunkSatisfied && !isLastRawLine) {
      currentHunk.lines.push({
        kind: 'context',
        text: '',
        oldLineNumber: currentHunk.oldLine,
        newLineNumber: currentHunk.newLine,
      });
      currentHunk.oldLine += 1;
      currentHunk.newLine += 1;
      currentHunk.seenOld += 1;
      currentHunk.seenNew += 1;
      emittedHunkLines += 1;
    } else {
      currentHunk.lines.push({
        kind: 'meta',
        text: line,
        oldLineNumber: null,
        newLineNumber: null,
      });
      emittedHunkLines += 1;
      currentHunk.incomplete = true;
      currentFile.incompleteTail = true;
      incompleteTail = true;
    }
  }

  if (options?.hasMore === true && rawText.length > 0) {
    truncated = true;
    incompleteTail = true;
    if (truncatedReason === null) {
      truncatedReason = 'slice_has_more';
    }
    const lastFile = mutableFiles[mutableFiles.length - 1];
    if (lastFile) {
      lastFile.incompleteTail = true;
      const lastHunk = lastFile.hunks[lastFile.hunks.length - 1];
      if (lastHunk) {
        lastHunk.incomplete = true;
      }
    }
  }

  const files = mutableFiles.map((f, idx) =>
    finalizeFile(f, !stoppedByCap && idx === mutableFiles.length - 1),
  );
  if (files.some((f) => f.incompleteTail)) {
    incompleteTail = true;
  }

  return {
    files,
    totalAdditions,
    totalDeletions,
    truncated,
    truncatedReason,
    incompleteTail,
    omittedFileCount,
    omittedLineCount,
  };
}
