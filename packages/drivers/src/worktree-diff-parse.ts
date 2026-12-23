// packages/drivers/src/worktree-diff-parse.ts — Git -z 变更解析、scope 坐标裁剪、unified diff 二次过滤与 UTF-8 安全截断

import {
  ContractError,
  ERROR_CODES,
  type WorktreeScopeGap,
} from '@ovsr/protocol';

export const DEFAULT_MAX_DIFF_BYTES = 4 * 1024 * 1024;

export interface GitNameStatusEntry {
  readonly status: string;
  readonly path: string;
  readonly oldPath?: string;
}

export interface ClassifiedChanges {
  readonly changed: readonly string[];
  readonly added: readonly string[];
  readonly deleted: readonly string[];
  readonly outOfScope: readonly string[];
  readonly scopeGaps: readonly WorktreeScopeGap[];
}

export interface FilteredDiffResult {
  readonly diffText: string;
  readonly scopeGaps: readonly WorktreeScopeGap[];
}

export interface TruncatedTextResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly maxBytes: number;
}

/**
 * 校验并规范化 Git 输出相对路径：
 * - 允许超 512 字符及合法首尾空格（不套用 MCP 外部路径长度限制，不做 trim）；
 * - 拒绝控制字符（NUL/CR/LF）、绝对路径、盘符前缀与 `..` 回跳段。
 */
export function assertSafeGitRelPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'Git 输出包含空相对路径。');
  }
  if (/[\x00\r\n]/.test(rawPath)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `Git 输出路径含非法控制字符：${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[A-Za-z]:/.test(rawPath)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `Git 输出包含非法绝对路径：${rawPath}`);
  }
  const normalized = rawPath.replaceAll('\\', '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `Git 输出路径含非法段：${rawPath}`);
    }
  }
  return normalized;
}

/** 规范化用户/工作树 cwdRel（'.' 表示检出根；严禁接受前导 /、\ 或盘符的绝对路径）。 */
export function normalizeCwdRel(rawCwdRel: string | undefined): string {
  if (rawCwdRel === undefined || rawCwdRel === '' || rawCwdRel === '.') {
    return '.';
  }
  if (/[\x00\r\n]/.test(rawCwdRel)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `cwdRel 含非法控制字符：${JSON.stringify(rawCwdRel)}`);
  }
  if (
    rawCwdRel.startsWith('/') ||
    rawCwdRel.startsWith('\\') ||
    /^[A-Za-z]:/.test(rawCwdRel)
  ) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `cwdRel 必须为相对路径：${rawCwdRel}`);
  }
  const clean = rawCwdRel.replaceAll('\\', '/').replace(/\/+$/g, '');
  if (clean.length === 0 || clean === '.') return '.';
  const segments = clean.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || /^[A-Za-z]:/.test(seg)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法 cwdRel：${rawCwdRel}`);
    }
  }
  return segments.join('/');
}

/** 将基于 cwd 的 scope 路径列表转换为基于 checkout 根的规范坐标。 */
export function translateScopeToCheckout(
  scope: readonly string[] | undefined,
  cwdRel: string = '.',
): string[] {
  if (!Array.isArray(scope) || scope.length === 0) return [];
  const normCwdRel = normalizeCwdRel(cwdRel);
  const out = new Set<string>();

  for (const item of scope) {
    if (typeof item !== 'string') continue;
    let rel = item.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (rel === '' || rel === '.') {
      if (normCwdRel === '.') {
        return []; // 覆盖全仓库
      }
      out.add(normCwdRel);
      continue;
    }
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `scope 必须为相对路径：${item}`);
    }
    const segs = rel.split('/');
    if (segs.some((s) => s === '..' || s === '.' || s.length === 0)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `scope 含非法路径段：${item}`);
    }
    rel = normCwdRel === '.' ? segs.join('/') : `${normCwdRel}/${segs.join('/')}`;
    out.add(rel);
  }

  return [...out].sort();
}

/** 判定检出相对路径是否命中 scope（空 scope 全量；匹配路径本身或 `/` 子孙；Windows 忽略大小写）。 */
export function isPathInScope(
  checkoutRelPath: string,
  checkoutScopes: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (checkoutScopes.length === 0) return true;
  const cmp = (s: string) => (platform === 'win32' ? s.toLowerCase() : s);
  const target = cmp(checkoutRelPath);
  for (const rawScope of checkoutScopes) {
    const sc = cmp(rawScope);
    if (target === sc || target.startsWith(`${sc}/`)) {
      return true;
    }
  }
  return false;
}

/** 解析 `git diff --name-status -z <baseline>` 输出。 */
export function parseGitNameStatusZ(stdout: string): GitNameStatusEntry[] {
  if (stdout.length === 0) return [];
  const tokens = stdout.split('\0');
  const entries: GitNameStatusEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const status = tokens[i]!;
    if (status.length === 0) {
      i += 1;
      continue;
    }
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldRaw = tokens[i + 1];
      const newRaw = tokens[i + 2];
      if (oldRaw === undefined || newRaw === undefined) {
        throw new ContractError(ERROR_CODES.INTERNAL_ERROR, 'git --name-status -z 重命名记录不完整。');
      }
      entries.push({
        status,
        oldPath: assertSafeGitRelPath(oldRaw),
        path: assertSafeGitRelPath(newRaw),
      });
      i += 3;
    } else {
      const pRaw = tokens[i + 1];
      if (pRaw === undefined) {
        throw new ContractError(ERROR_CODES.INTERNAL_ERROR, 'git --name-status -z 路径记录不完整。');
      }
      entries.push({
        status,
        path: assertSafeGitRelPath(pRaw),
      });
      i += 2;
    }
  }
  return entries;
}

/** 解析 `git ls-files --others --exclude-standard -z` 输出。 */
export function parseGitLsFilesZ(stdout: string): string[] {
  if (stdout.length === 0) return [];
  const out: string[] = [];
  for (const token of stdout.split('\0')) {
    if (token.length === 0) continue;
    out.push(assertSafeGitRelPath(token));
  }
  return out;
}

/**
 * 将 name-status 与未跟踪文件归类为互斥、去重、排序的 changed/added/deleted + outOfScope + scopeGaps：
 * - R 计旧路径删除、新路径新增；C 计新路径新增；
 * - 同路径未跟踪文件覆盖删除分类。
 */
export function classifyWorktreeChanges(input: {
  readonly nameStatus: readonly GitNameStatusEntry[];
  readonly untracked: readonly string[];
  readonly checkoutScopes: readonly string[];
  readonly platform?: NodeJS.Platform;
}): ClassifiedChanges {
  const platform = input.platform ?? process.platform;
  const changedAll = new Set<string>();
  const addedAll = new Set<string>();
  const deletedAll = new Set<string>();
  const scopeGaps: WorktreeScopeGap[] = [];
  const gapKeySet = new Set<string>();

  for (const entry of input.nameStatus) {
    const code = entry.status[0];
    if (code === 'R' && entry.oldPath) {
      deletedAll.add(entry.oldPath);
      addedAll.add(entry.path);
      const oldIn = isPathInScope(entry.oldPath, input.checkoutScopes, platform);
      const newIn = isPathInScope(entry.path, input.checkoutScopes, platform);
      if (oldIn !== newIn) {
        const key = `rename:${entry.oldPath}->${entry.path}`;
        if (!gapKeySet.has(key)) {
          gapKeySet.add(key);
          scopeGaps.push({
            kind: 'rename',
            oldPath: entry.oldPath,
            newPath: entry.path,
            oldInScope: oldIn,
            newInScope: newIn,
            direction: oldIn ? 'in_to_out' : 'out_to_in',
            reason: oldIn ? 'rename_left_scope' : 'rename_entered_scope',
          });
        }
      }
    } else if (code === 'C' && entry.oldPath) {
      addedAll.add(entry.path);
      const oldIn = isPathInScope(entry.oldPath, input.checkoutScopes, platform);
      const newIn = isPathInScope(entry.path, input.checkoutScopes, platform);
      if (oldIn !== newIn) {
        const key = `copy:${entry.oldPath}->${entry.path}`;
        if (!gapKeySet.has(key)) {
          gapKeySet.add(key);
          scopeGaps.push({
            kind: 'copy',
            oldPath: entry.oldPath,
            newPath: entry.path,
            oldInScope: oldIn,
            newInScope: newIn,
            direction: oldIn ? 'in_to_out' : 'out_to_in',
            reason: oldIn ? 'copy_left_scope' : 'copy_entered_scope',
          });
        }
      }
    } else if (code === 'A') {
      addedAll.add(entry.path);
    } else if (code === 'D') {
      deletedAll.add(entry.path);
    } else {
      changedAll.add(entry.path);
    }
  }

  // 同路径未跟踪文件覆盖删除分类，保持三类互斥
  for (const filePath of input.untracked) {
    deletedAll.delete(filePath);
    if (!changedAll.has(filePath)) {
      addedAll.add(filePath);
    }
  }

  // 保证互斥：changed 优先，其次 added，最后 deleted
  for (const p of changedAll) {
    addedAll.delete(p);
    deletedAll.delete(p);
  }
  for (const p of addedAll) {
    deletedAll.delete(p);
  }

  const changed: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];
  const outOfScopeSet = new Set<string>();

  for (const p of changedAll) {
    if (isPathInScope(p, input.checkoutScopes, platform)) changed.push(p);
    else outOfScopeSet.add(p);
  }
  for (const p of addedAll) {
    if (isPathInScope(p, input.checkoutScopes, platform)) added.push(p);
    else outOfScopeSet.add(p);
  }
  for (const p of deletedAll) {
    if (isPathInScope(p, input.checkoutScopes, platform)) deleted.push(p);
    else outOfScopeSet.add(p);
  }

  changed.sort();
  added.sort();
  deleted.sort();

  return {
    changed,
    added,
    deleted,
    outOfScope: [...outOfScopeSet].sort(),
    scopeGaps,
  };
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      // 按 Unicode 码点推进，避免引号路径中 4 字节字符（如 emoji）代理对被切裂
      const cp = inner.codePointAt(i)!;
      const str = String.fromCodePoint(cp);
      const encoded = Buffer.from(str, 'utf8');
      for (const b of encoded) bytes.push(b);
      if (cp > 0xffff) {
        i += 1;
      }
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) break;
    if (next >= '0' && next <= '7') {
      const oct = inner.slice(i + 1, i + 4);
      bytes.push(Number.parseInt(oct, 8));
      i += 3;
    } else if (next === 't') {
      bytes.push(0x09);
      i += 1;
    } else if (next === 'n') {
      bytes.push(0x0a);
      i += 1;
    } else if (next === 'r') {
      bytes.push(0x0d);
      i += 1;
    } else {
      bytes.push(next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(p: string, expectedSide: 'a' | 'b'): string {
  const unquoted = unquoteGitPath(p);
  if (unquoted.startsWith(`${expectedSide}/`)) {
    return unquoted.slice(2);
  }
  // 兼容外部传入的 mnemonicPrefix（i/w/c/o）
  if (/^[aiwco]\//.test(unquoted)) {
    return unquoted.slice(2);
  }
  return unquoted;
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

function stripTrailingCr(text: string): string {
  return text.endsWith('\r') ? text.slice(0, -1) : text;
}

function parseDiffGitHeaderPaths(headerLine: string): { readonly oldPath: string; readonly newPath: string } | null {
  // 仅剥离 CR，严禁 trimEnd 截断合法带尾随空格的 Git 文件路径（如 "pkg/file "）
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
      oldPath: stripDiffPrefix(rawA, 'a'),
      newPath: stripDiffPrefix(rawB, 'b'),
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
          oldPath: stripDiffPrefix(rawA, 'a'),
          newPath: stripDiffPrefix(rawB, 'b'),
        };
      }
    }
  }

  // 3. 两侧均不带引号：优先识别对称相同路径（兼容路径本身含 " b/"，如 pkg/a b/f.ts）
  const mid = Math.floor(rest.length / 2);
  if (rest.length % 2 === 1 && rest[mid] === ' ') {
    const left = rest.slice(0, mid);
    const right = rest.slice(mid + 1);
    const normLeft = stripDiffPrefix(left, 'a');
    const normRight = stripDiffPrefix(right, 'b');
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
        oldPath: stripDiffPrefix(rawA, 'a'),
        newPath: stripDiffPrefix(rawB, 'b'),
      };
    }
  }

  return null;
}

function parseUnifiedMinusPlusPath(line: string, expectedSide: 'a' | 'b'): string | null {
  // 仅剥离 CR 与可选制表符时间戳，保留文件名合法尾随空格
  const raw = stripTrailingCr(line.slice(4)).replace(/\t.*$/, '');
  if (raw === '/dev/null' || raw.length === 0) return null;
  return stripDiffPrefix(raw, expectedSide);
}

/**
 * 对 unified diff 按文件段执行二次过滤：
 * - 核查新旧两侧路径是否均落在 scope 内；
 * - 跨范围 rename/copy 段丢弃并记录到 scopeGaps；
 * - 完全范围外段静默丢弃。
 */
export function filterUnifiedDiffByScope(
  rawDiff: string,
  checkoutScopes: readonly string[],
  platform: NodeJS.Platform = process.platform,
): FilteredDiffResult {
  if (rawDiff.length === 0 || checkoutScopes.length === 0) {
    return { diffText: rawDiff, scopeGaps: [] };
  }

  const sections: string[] = [];
  const lines = rawDiff.split('\n');
  let current: string[] = [];

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current.length > 0) {
        sections.push(current.join('\n'));
      }
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    sections.push(current.join('\n'));
  }

  const kept: string[] = [];
  const scopeGaps: WorktreeScopeGap[] = [];

  for (const section of sections) {
    const firstNewline = section.indexOf('\n');
    const header = firstNewline === -1 ? section : section.slice(0, firstNewline);
    if (!header.startsWith('diff --git ')) {
      continue;
    }

    let parsed = parseDiffGitHeaderPaths(header);
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    let copyFrom: string | null = null;
    let copyTo: string | null = null;
    let minusPath: string | null = null;
    let plusPath: string | null = null;

    for (const rawLine of section.split('\n').slice(1, 16)) {
      const line = stripTrailingCr(rawLine);
      if (line.startsWith('rename from ')) renameFrom = unquoteGitPath(line.slice(12));
      else if (line.startsWith('rename to ')) renameTo = unquoteGitPath(line.slice(10));
      else if (line.startsWith('copy from ')) copyFrom = unquoteGitPath(line.slice(10));
      else if (line.startsWith('copy to ')) copyTo = unquoteGitPath(line.slice(8));
      else if (line.startsWith('--- ')) minusPath = parseUnifiedMinusPlusPath(line, 'a');
      else if (line.startsWith('+++ ')) plusPath = parseUnifiedMinusPlusPath(line, 'b');
      else if (line.startsWith('@@ ')) break;
    }

    if (renameFrom && renameTo) {
      parsed = { oldPath: renameFrom, newPath: renameTo };
    } else if (copyFrom && copyTo) {
      parsed = { oldPath: copyFrom, newPath: copyTo };
    } else if (minusPath || plusPath) {
      // 非重命名/复制段以明确的 --- / +++ 头交叉消歧，避免路径含 " b/" 时被误拆
      const sameNonRename =
        (minusPath !== null && plusPath !== null && minusPath === plusPath) ||
        (minusPath === null && plusPath !== null) ||
        (minusPath !== null && plusPath === null);
      if (sameNonRename || !parsed) {
        const fallbackPath = plusPath ?? minusPath!;
        parsed = { oldPath: minusPath ?? fallbackPath, newPath: plusPath ?? fallbackPath };
      }
    }
    if (!parsed) continue;

    const oldIn = isPathInScope(parsed.oldPath, checkoutScopes, platform);
    const newIn = isPathInScope(parsed.newPath, checkoutScopes, platform);

    if (parsed.oldPath !== parsed.newPath && oldIn !== newIn) {
      const isCopy = Boolean(copyFrom && copyTo);
      scopeGaps.push({
        kind: isCopy ? 'copy' : 'rename',
        oldPath: parsed.oldPath,
        newPath: parsed.newPath,
        oldInScope: oldIn,
        newInScope: newIn,
        direction: oldIn ? 'in_to_out' : 'out_to_in',
        reason: isCopy
          ? oldIn
            ? 'copy_left_scope'
            : 'copy_entered_scope'
          : oldIn
            ? 'rename_left_scope'
            : 'rename_entered_scope',
      });
      continue;
    }

    if (oldIn && newIn) {
      kept.push(section);
    }
  }

  return {
    diffText: kept.join('\n'),
    scopeGaps,
  };
}

export interface DiffSectionPathPair {
  readonly oldPath: string;
  readonly newPath: string;
}

/** 提取 unified diff 中全部文件段的路径对（供 changes 归档一致性校验与二次范围过滤复用）。 */
export function extractDiffSectionPaths(rawDiff: string): DiffSectionPathPair[] {
  if (rawDiff.trim().length === 0) return [];
  const sections: string[] = [];
  let current: string[] = [];
  for (const line of rawDiff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (current.length > 0) sections.push(current.join('\n'));
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current.join('\n'));

  const pairs: DiffSectionPathPair[] = [];
  for (const section of sections) {
    const firstNl = section.indexOf('\n');
    const header = firstNl === -1 ? section : section.slice(0, firstNl);
    let parsed = parseDiffGitHeaderPaths(header);
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    let copyFrom: string | null = null;
    let copyTo: string | null = null;
    let minusPath: string | null = null;
    let plusPath: string | null = null;

    for (const rawLine of section.split('\n').slice(1, 16)) {
      const line = stripTrailingCr(rawLine);
      if (line.startsWith('rename from ')) renameFrom = unquoteGitPath(line.slice(12));
      else if (line.startsWith('rename to ')) renameTo = unquoteGitPath(line.slice(10));
      else if (line.startsWith('copy from ')) copyFrom = unquoteGitPath(line.slice(10));
      else if (line.startsWith('copy to ')) copyTo = unquoteGitPath(line.slice(8));
      else if (line.startsWith('--- ')) minusPath = parseUnifiedMinusPlusPath(line, 'a');
      else if (line.startsWith('+++ ')) plusPath = parseUnifiedMinusPlusPath(line, 'b');
      else if (line.startsWith('@@ ')) break;
    }

    if (renameFrom && renameTo) {
      parsed = { oldPath: renameFrom, newPath: renameTo };
    } else if (copyFrom && copyTo) {
      parsed = { oldPath: copyFrom, newPath: copyTo };
    } else if (minusPath || plusPath) {
      const sameNonRename =
        (minusPath !== null && plusPath !== null && minusPath === plusPath) ||
        (minusPath === null && plusPath !== null) ||
        (minusPath !== null && plusPath === null);
      if (sameNonRename || !parsed) {
        const fallbackPath = plusPath ?? minusPath!;
        parsed = { oldPath: minusPath ?? fallbackPath, newPath: plusPath ?? fallbackPath };
      }
    }
    if (parsed) {
      pairs.push(parsed);
    }
  }
  return pairs;
}

/** UTF-8 字节安全截断（绝不切裂多字节字符或代理对）。 */
export function truncateUtf8Safe(text: string, maxBytes: number): TruncatedTextResult {
  const originalBytes = Buffer.byteLength(text, 'utf8');
  if (originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes, maxBytes };
  }

  const budget = Math.max(0, Math.floor(maxBytes));
  let byteCount = 0;
  let cutIndex = 0;

  while (cutIndex < text.length) {
    const codePoint = text.codePointAt(cutIndex)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (byteCount + charBytes > budget) break;
    byteCount += charBytes;
    cutIndex += step;
  }

  return {
    text: text.slice(0, cutIndex),
    truncated: true,
    originalBytes,
    maxBytes: budget,
  };
}
