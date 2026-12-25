// packages/drivers/src/worktree-diff-parse.ts — Git -z 变更解析、scope 坐标裁剪、unified diff 二次过滤与 UTF-8 安全截断

import {
  ContractError,
  ERROR_CODES,
  extractDiffSectionPaths,
  resolveUnifiedDiffSectionPaths,
  type DiffSectionPathPair,
  type WorktreeScopeGap,
} from '@ovsr/protocol';

export { extractDiffSectionPaths, type DiffSectionPathPair };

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
    const sectionLines = section.split('\n');
    const header = sectionLines[0] ?? '';
    if (!header.startsWith('diff --git ')) {
      continue;
    }

    const parsed = resolveUnifiedDiffSectionPaths(header, sectionLines.slice(1, 17));
    if (!parsed) continue;

    const oldIn = isPathInScope(parsed.oldPath, checkoutScopes, platform);
    const newIn = isPathInScope(parsed.newPath, checkoutScopes, platform);

    if (parsed.oldPath !== parsed.newPath && oldIn !== newIn) {
      scopeGaps.push({
        kind: parsed.isCopy ? 'copy' : 'rename',
        oldPath: parsed.oldPath,
        newPath: parsed.newPath,
        oldInScope: oldIn,
        newInScope: newIn,
        direction: oldIn ? 'in_to_out' : 'out_to_in',
        reason: parsed.isCopy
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
