// packages/protocol/src/diff-path.ts — 纯 ES2022 Git 路径解引号与 Unified Diff 段路径提取（零 Buffer、零 node:*、零 DOM）

export interface DiffSectionPathPair {
  readonly oldPath: string;
  readonly newPath: string;
}

export interface ResolvedDiffSectionPaths extends DiffSectionPathPair {
  readonly isRename: boolean;
  readonly isCopy: boolean;
}

function pushUtf8CodePoint(bytes: number[], cp: number): void {
  if (cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    bytes.push(0xef, 0xbf, 0xbd);
    return;
  }
  if (cp <= 0x7f) {
    bytes.push(cp);
  } else if (cp <= 0x7ff) {
    bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
  } else if (cp <= 0xffff) {
    bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  } else {
    bytes.push(
      0xf0 | (cp >> 18),
      0x80 | ((cp >> 12) & 0x3f),
      0x80 | ((cp >> 6) & 0x3f),
      0x80 | (cp & 0x3f),
    );
  }
}

function decodeUtf8Bytes(bytes: readonly number[]): string {
  let out = '';
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b0 = bytes[i]! & 0xff;
    if (b0 <= 0x7f) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 < len) {
        const b1 = bytes[i + 1]! & 0xff;
        if ((b1 & 0xc0) === 0x80) {
          out += String.fromCodePoint(((b0 & 0x1f) << 6) | (b1 & 0x3f));
          i += 2;
          continue;
        }
      }
      out += '\uFFFD';
      i += 1;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 < len) {
        const b1 = bytes[i + 1]! & 0xff;
        const b2 = bytes[i + 2]! & 0xff;
        const validB1 =
          (b1 & 0xc0) === 0x80 && !(b0 === 0xe0 && b1 < 0xa0) && !(b0 === 0xed && b1 > 0x9f);
        if (validB1 && (b2 & 0xc0) === 0x80) {
          out += String.fromCodePoint(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
          i += 3;
          continue;
        }
      }
      out += '\uFFFD';
      i += 1;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 < len) {
        const b1 = bytes[i + 1]! & 0xff;
        const b2 = bytes[i + 2]! & 0xff;
        const b3 = bytes[i + 3]! & 0xff;
        const validB1 =
          (b1 & 0xc0) === 0x80 && !(b0 === 0xf0 && b1 < 0x90) && !(b0 === 0xf4 && b1 > 0x8f);
        if (validB1 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
          out += String.fromCodePoint(
            ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f),
          );
          i += 4;
          continue;
        }
      }
      out += '\uFFFD';
      i += 1;
      continue;
    }
    out += '\uFFFD';
    i += 1;
  }
  return out;
}

export function stripTrailingCr(text: string): string {
  return text.endsWith('\r') ? text.slice(0, -1) : text;
}

function findQuotedEnd(text: string, startQuoteIdx: number): number {
  let idx = startQuoteIdx + 1;
  while (idx < text.length) {
    if (text[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (text[idx] === '"') return idx;
    idx += 1;
  }
  return -1;
}

/**
 * 纯 ES2022 解码 Git C-escape 引号路径（支持八进制 UTF-8 字节、\t/\n/\r/\"/\\ 与字面多字节 Unicode/emoji）。
 */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      const cp = inner.codePointAt(i)!;
      pushUtf8CodePoint(bytes, cp);
      if (cp > 0xffff) {
        i += 1;
      }
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) break;
    if (next >= '0' && next <= '7') {
      let end = i + 1;
      while (end < inner.length && end < i + 4 && inner[end]! >= '0' && inner[end]! <= '7') {
        end += 1;
      }
      const oct = inner.slice(i + 1, end);
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i = end - 1;
    } else if (next === 'a') {
      bytes.push(0x07);
      i += 1;
    } else if (next === 'b') {
      bytes.push(0x08);
      i += 1;
    } else if (next === 'f') {
      bytes.push(0x0c);
      i += 1;
    } else if (next === 'n') {
      bytes.push(0x0a);
      i += 1;
    } else if (next === 'r') {
      bytes.push(0x0d);
      i += 1;
    } else if (next === 't') {
      bytes.push(0x09);
      i += 1;
    } else if (next === 'v') {
      bytes.push(0x0b);
      i += 1;
    } else {
      const cp = inner.codePointAt(i + 1)!;
      pushUtf8CodePoint(bytes, cp);
      i += cp > 0xffff ? 2 : 1;
    }
  }
  return decodeUtf8Bytes(bytes);
}

/** 剥离 Git diff 路径前缀（a/、b/ 或 mnemonicPrefix i/w/c/o/）并解码引号。 */
export function stripDiffPathPrefix(raw: string, expectedSide: 'a' | 'b'): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted.startsWith(`${expectedSide}/`)) {
    return unquoted.slice(2);
  }
  if (/^[aiwco]\//.test(unquoted)) {
    return unquoted.slice(2);
  }
  return unquoted;
}

/** 解析 `diff --git <old> <new>` 头部路径对（兼容引号、空格、尾随空格与含 " b/" 路径）。 */
export function parseDiffGitHeaderPaths(headerLine: string): DiffSectionPathPair | null {
  if (!headerLine.startsWith('diff --git ')) return null;
  const rest = stripTrailingCr(headerLine.slice('diff --git '.length));
  if (rest.length === 0) return null;

  // 1. 旧路径带引号（新路径可带或不带引号）
  if (rest.startsWith('"')) {
    const endA = findQuotedEnd(rest, 0);
    if (endA === -1 || rest[endA + 1] !== ' ') return null;
    const rawA = rest.slice(0, endA + 1);
    const rawB = rest.slice(endA + 2);
    if (!rawA || !rawB) return null;
    return {
      oldPath: stripDiffPathPrefix(rawA, 'a'),
      newPath: stripDiffPathPrefix(rawB, 'b'),
    };
  }

  // 2. 旧路径不带引号、新路径带引号
  if (rest.endsWith('"')) {
    const quoteB = rest.indexOf(' "');
    if (quoteB !== -1) {
      const rawA = rest.slice(0, quoteB);
      const rawB = rest.slice(quoteB + 1);
      if (rawA && rawB) {
        return {
          oldPath: stripDiffPathPrefix(rawA, 'a'),
          newPath: stripDiffPathPrefix(rawB, 'b'),
        };
      }
    }
  }

  // 3. 两侧均不带引号：优先识别对称相同路径（兼容路径本身含 " b/"，如 pkg/a b/f.ts）
  const mid = Math.floor(rest.length / 2);
  if (rest.length % 2 === 1 && rest[mid] === ' ') {
    const left = rest.slice(0, mid);
    const right = rest.slice(mid + 1);
    const normLeft = stripDiffPathPrefix(left, 'a');
    const normRight = stripDiffPathPrefix(right, 'b');
    if (normLeft.length > 0 && normLeft === normRight) {
      return {
        oldPath: normLeft,
        newPath: normRight,
      };
    }
  }

  // 4. 两侧路径不同的非引号情况：寻找标准 " b/" 边界
  const marker = ' b/';
  const splitIdx = rest.lastIndexOf(marker);
  if (splitIdx !== -1) {
    const rawA = rest.slice(0, splitIdx);
    const rawB = rest.slice(splitIdx + 1);
    if (rawA.length > 0 && rawB.length > 0) {
      return {
        oldPath: stripDiffPathPrefix(rawA, 'a'),
        newPath: stripDiffPathPrefix(rawB, 'b'),
      };
    }
  }

  return null;
}

/** 解析 `--- ` / `+++ ` 路径行（保留合法尾随空格，忽略制表符时间戳与 /dev/null）。 */
export function parseUnifiedMinusPlusPath(line: string, expectedSide: 'a' | 'b'): string | null {
  if (line.length < 4) return null;
  const raw = stripTrailingCr(line.slice(4)).replace(/\t.*$/, '');
  if (raw === '/dev/null' || raw.length === 0) return null;
  return stripDiffPathPrefix(raw, expectedSide);
}

/** 结合 diff --git 头与段内元信息行（rename/copy/---/+++）消歧并解析最终路径对。 */
export function resolveUnifiedDiffSectionPaths(
  headerLine: string,
  sectionBodyLines: readonly string[],
): ResolvedDiffSectionPaths | null {
  let parsed = parseDiffGitHeaderPaths(headerLine);
  let renameFrom: string | null = null;
  let renameTo: string | null = null;
  let copyFrom: string | null = null;
  let copyTo: string | null = null;
  let minusPath: string | null = null;
  let plusPath: string | null = null;

  const limit = Math.min(sectionBodyLines.length, 16);
  for (let i = 0; i < limit; i += 1) {
    const line = stripTrailingCr(sectionBodyLines[i]!);
    if (line.startsWith('rename from ')) renameFrom = unquoteGitPath(line.slice(12));
    else if (line.startsWith('rename to ')) renameTo = unquoteGitPath(line.slice(10));
    else if (line.startsWith('copy from ')) copyFrom = unquoteGitPath(line.slice(10));
    else if (line.startsWith('copy to ')) copyTo = unquoteGitPath(line.slice(8));
    else if (line.startsWith('--- ')) minusPath = parseUnifiedMinusPlusPath(line, 'a');
    else if (line.startsWith('+++ ')) plusPath = parseUnifiedMinusPlusPath(line, 'b');
    else if (line.startsWith('@@ ')) break;
  }

  if (renameFrom && renameTo) {
    return { oldPath: renameFrom, newPath: renameTo, isRename: true, isCopy: false };
  }
  if (copyFrom && copyTo) {
    return { oldPath: copyFrom, newPath: copyTo, isRename: false, isCopy: true };
  }
  if (minusPath || plusPath) {
    const sameNonRename =
      (minusPath !== null && plusPath !== null && minusPath === plusPath) ||
      (minusPath === null && plusPath !== null) ||
      (minusPath !== null && plusPath === null);
    if (sameNonRename || !parsed) {
      const fallbackPath = plusPath ?? minusPath!;
      parsed = { oldPath: minusPath ?? fallbackPath, newPath: plusPath ?? fallbackPath };
    }
  }
  if (!parsed) return null;
  return {
    oldPath: parsed.oldPath,
    newPath: parsed.newPath,
    isRename: false,
    isCopy: false,
  };
}

/** 提取 unified diff 中全部 `diff --git` 文件段的路径对（供驱动侧范围过滤与归档一致性校验复用）。 */
export function extractDiffSectionPaths(rawDiff: string): DiffSectionPathPair[] {
  if (rawDiff.trim().length === 0) return [];
  const pairs: DiffSectionPathPair[] = [];
  const lines = rawDiff.split('\n');
  let header: string | null = null;
  let body: string[] = [];

  const flush = (): void => {
    if (header === null) return;
    const resolved = resolveUnifiedDiffSectionPaths(header, body);
    if (resolved) {
      pairs.push({ oldPath: resolved.oldPath, newPath: resolved.newPath });
    }
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      header = line;
      body = [];
    } else if (header !== null) {
      body.push(line);
    }
  }
  flush();
  return pairs;
}
