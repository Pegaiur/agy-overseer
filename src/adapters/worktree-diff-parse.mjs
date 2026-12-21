// Git 输出纯解析与 scope 裁剪模块（零 I/O、零子进程，仅依赖 shared/primitives.mjs 常量）。
import { RESERVED_WIN_NAMES } from '../shared/primitives.mjs';

const GIT_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function gitPath(rawPath) {
  return rawPath.replace(/\\/g, '/');
}

export function normalizeMatchCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * 独立解析 Git porcelain / diff / ls-files -z 输出的仓库相对路径（不套用 MCP 512 字符或首尾空格输入限制）：
 * - 允许超过 512 字符的深层路径以及含前导/尾随空格的合法文件名；
 * - 遇到空路径、控制字符、绝对路径/盘符/ADS 冒号、Windows 保留设备名或 ./.. 上跳等无法安全解释的条目时返回 null，交由调用方阻断而非静默跳过。
 */
export function normalizeGitStatusRelPath(rawRel) {
  if (typeof rawRel !== 'string') return null;
  if (rawRel.length === 0 || GIT_CONTROL_CHAR_RE.test(rawRel)) return null;
  if (rawRel.startsWith('/') || rawRel.startsWith('\\')) return null;
  if (/^[a-zA-Z]:/.test(rawRel) || rawRel.includes(':')) return null;
  const unified = rawRel.replace(/\\/g, '/').replace(/\/+$/, '');
  if (unified.length === 0) return null;
  const segs = unified.split('/');
  for (const seg of segs) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      return null;
    }
    const base = seg.split('.')[0].toUpperCase();
    if (RESERVED_WIN_NAMES.has(base)) {
      return null;
    }
  }
  return unified;
}

export function parsePorcelainStatusZStrict(stdout) {
  const entries = [];
  if (stdout === '' || stdout == null) return { ok: true, entries };
  if (typeof stdout !== 'string') return { ok: false, entries: [] };
  const tokens = stdout.split('\0');
  // git status --porcelain -z 每条记录以 NUL 结尾，末位固定为空串；若末位非空说明输出截断或格式异常
  const trailing = tokens.pop();
  if (trailing !== '') {
    return { ok: false, entries: [] };
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4 || token[2] !== ' ') {
      return { ok: false, entries: [] };
    }
    const status = token.slice(0, 2);
    const entry = { status, path: gitPath(token.slice(3)) };
    if (status.includes('R') || status.includes('C')) {
      if (i + 1 >= tokens.length || !tokens[i + 1]) {
        return { ok: false, entries: [] };
      }
      entry.oldPath = gitPath(tokens[++i]);
    }
    entries.push(entry);
  }
  return { ok: true, entries };
}

export function parseNameStatusZ(stdout) {
  const entries = [];
  if (!stdout) return entries;
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++];
    if (!status) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      entries.push({ status, oldPath: gitPath(tokens[i++] || ''), path: gitPath(tokens[i++] || '') });
    } else {
      entries.push({ status, path: gitPath(tokens[i++] || '') });
    }
  }
  return entries;
}

export function parseNulPathsZ(stdout) {
  if (!stdout) return [];
  return stdout.split('\0').filter((p) => p.length > 0).map(gitPath);
}

export function isDirtyMatchScope(dirtyPath, scope) {
  const cleanDirty = normalizeMatchCase(dirtyPath.replace(/\/+$/, ''));
  return scope.some((rawS) => {
    const s = normalizeMatchCase(rawS);
    return cleanDirty === s || cleanDirty.startsWith(`${s}/`) || s.startsWith(`${cleanDirty}/`);
  });
}

export function isPathInScope(relPath, scope) {
  if (!Array.isArray(scope) || scope.length === 0) return true;
  const target = normalizeMatchCase(relPath);
  return scope.some((rawS) => {
    const s = normalizeMatchCase(rawS);
    return target === s || target.startsWith(`${s}/`);
  });
}

export function unescapeGitQuotedPath(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) {
    return gitPath(trimmed);
  }
  const inner = trimmed.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    i += 1;
    if (i >= inner.length) break;
    const esc = inner[i];
    if (esc >= '0' && esc <= '7' && i + 2 < inner.length && /[0-7]{2}/.test(inner.slice(i + 1, i + 3))) {
      bytes.push(parseInt(inner.slice(i, i + 3), 8));
      i += 2;
    } else if (esc === 'n') bytes.push(0x0a);
    else if (esc === 'r') bytes.push(0x0d);
    else if (esc === 't') bytes.push(0x09);
    else if (esc === 'b') bytes.push(0x08);
    else if (esc === 'f') bytes.push(0x0c);
    else if (esc === 'a') bytes.push(0x07);
    else if (esc === 'v') bytes.push(0x0b);
    else if (esc === '\\' || esc === '"') bytes.push(esc.charCodeAt(0));
    else {
      const encoded = Buffer.from(esc, 'utf8');
      for (const b of encoded) bytes.push(b);
    }
  }
  return gitPath(Buffer.from(bytes).toString('utf8'));
}

function stripDiffSidePrefix(rawPath, prefix) {
  const unquoted = unescapeGitQuotedPath(rawPath);
  if (unquoted === '/dev/null') return null;
  if (unquoted.startsWith(prefix)) return gitPath(unquoted.slice(prefix.length));
  return unquoted;
}

function trySymmetricDiffGitSplit(rest) {
  if (!rest.startsWith('a/')) return null;
  if (rest.length < 7 || (rest.length - 5) % 2 !== 0) return null;
  const pLen = (rest.length - 5) / 2;
  if (rest.slice(2 + pLen, 5 + pLen) !== ' b/') return null;
  const p1 = rest.slice(2, 2 + pLen);
  const p2 = rest.slice(5 + pLen);
  if (p1 !== p2) return null;
  const clean = gitPath(p1);
  return { oldPath: clean, newPath: clean };
}

export function parseDiffGitHeaderLine(line) {
  // 解析 `diff --git a/... b/...` 或带引号路径 `diff --git "a/..." "b/..."`（优先对称拆分以兼容含空格路径）
  const rest = line.slice('diff --git '.length);
  const symmetric = trySymmetricDiffGitSplit(rest);
  if (symmetric) return symmetric;

  if (rest.includes('"')) {
    const tokens = [];
    let i = 0;
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === ' ') i += 1;
      if (i >= rest.length) break;
      if (rest[i] === '"') {
        let j = i + 1;
        while (j < rest.length) {
          if (rest[j] === '\\') { j += 2; continue; }
          if (rest[j] === '"') { j += 1; break; }
          j += 1;
        }
        tokens.push(rest.slice(i, j));
        i = j;
      } else {
        let j = i;
        while (j < rest.length && rest[j] !== ' ') j += 1;
        tokens.push(rest.slice(i, j));
        i = j;
      }
    }
    if (tokens.length >= 2) {
      return {
        oldPath: stripDiffSidePrefix(tokens[0], 'a/'),
        newPath: stripDiffSidePrefix(tokens[1], 'b/'),
      };
    }
  }

  if (rest.startsWith('a/')) {
    const bIdx = rest.indexOf(' b/');
    if (bIdx > 2 && bIdx === rest.lastIndexOf(' b/')) {
      return {
        oldPath: gitPath(rest.slice(2, bIdx)),
        newPath: gitPath(rest.slice(bIdx + 3)),
      };
    }
  }

  const firstSpace = rest.indexOf(' ');
  if (firstSpace <= 0) return null;
  const oldPath = stripDiffSidePrefix(rest.slice(0, firstSpace), 'a/');
  const newPath = stripDiffSidePrefix(rest.slice(firstSpace + 1), 'b/');
  return { oldPath, newPath };
}

export function appendUniqueScopeGap(gaps, entry) {
  if (!Array.isArray(gaps)) return;
  const exists = gaps.some(
    (g) => g.kind === entry.kind && g.oldPath === entry.oldPath && g.newPath === entry.newPath,
  );
  if (!exists) gaps.push(entry);
}

/**
 * 将 unified diff 严格裁剪至 normalizedScope（checkout 坐标）：
 * - 遇到含 `diff --git ` 头的补丁时按文件段过滤，跨范围 rename/copy 段整段丢弃并记录 scopeGaps，绝不夹带越界内容；
 * - 遇到仅含 `--- `/`+++ ` 的极简补丁时校验两侧路径，任一越界则丢弃；
 * - 无补丁头文本仅在 outOfScope 为空且确无已知越界文件时保留（兼容纯文本测试桩），否则返回空串。
 */
export function filterUnifiedDiffByScope(
  rawDiff,
  normalizedScope,
  scopeGaps = null,
  { hasOutOfScope = false, hasInScopeTracked = true } = {},
) {
  if (!Array.isArray(normalizedScope) || normalizedScope.length === 0) {
    return String(rawDiff ?? '');
  }
  const text = String(rawDiff ?? '');
  if (!text.trim()) return '';

  const hasDiffGitHeader = /^diff --git /m.test(text);
  if (!hasDiffGitHeader) {
    const minusMatch = /^--- (.+)$/m.exec(text);
    const plusMatch = /^\+\+\+ (.+)$/m.exec(text);
    if (minusMatch || plusMatch) {
      const oldP = minusMatch ? stripDiffSidePrefix(minusMatch[1], 'a/') : null;
      const newP = plusMatch ? stripDiffSidePrefix(plusMatch[1], 'b/') : null;
      const oldIn = oldP ? isPathInScope(oldP, normalizedScope) : true;
      const newIn = newP ? isPathInScope(newP, normalizedScope) : true;
      if (oldIn && newIn && (oldP || newP)) return text;
      if (oldP && newP && oldIn !== newIn) {
        appendUniqueScopeGap(scopeGaps, {
          kind: 'cross_scope_rename',
          oldPath: oldP,
          newPath: newP,
          oldInScope: oldIn,
          newInScope: newIn,
          reason: oldIn ? 'target_out_of_scope' : 'source_out_of_scope',
        });
      }
      return '';
    }
    if (hasOutOfScope || !hasInScopeTracked) return '';
    return text;
  }

  const lines = text.split(/(?<=\n)/);
  const sections = [];
  let current = [];
  for (const line of lines) {
    if (line.startsWith('diff --git ') && current.length > 0) {
      sections.push(current.join(''));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current.join(''));

  const kept = [];
  for (const sec of sections) {
    if (!sec.startsWith('diff --git ')) continue;
    const firstNl = sec.indexOf('\n');
    const headerLine = (firstNl >= 0 ? sec.slice(0, firstNl) : sec).replace(/\r$/, '');

    let renameFrom = null;
    let renameTo = null;
    let copyFrom = null;
    let copyTo = null;
    let hasMinusLine = false;
    let hasPlusLine = false;
    let minusPath = null;
    let plusPath = null;
    for (const rawLine of sec.split(/\r?\n/)) {
      if (rawLine.startsWith('@@ ') || rawLine === 'GIT binary patch' || rawLine.startsWith('Binary files ')) break;
      if (rawLine.startsWith('rename from ')) renameFrom = unescapeGitQuotedPath(rawLine.slice('rename from '.length));
      else if (rawLine.startsWith('rename to ')) renameTo = unescapeGitQuotedPath(rawLine.slice('rename to '.length));
      else if (rawLine.startsWith('copy from ')) copyFrom = unescapeGitQuotedPath(rawLine.slice('copy from '.length));
      else if (rawLine.startsWith('copy to ')) copyTo = unescapeGitQuotedPath(rawLine.slice('copy to '.length));
      else if (rawLine.startsWith('--- ')) {
        hasMinusLine = true;
        minusPath = stripDiffSidePrefix(rawLine.slice('--- '.length), 'a/');
      } else if (rawLine.startsWith('+++ ')) {
        hasPlusLine = true;
        plusPath = stripDiffSidePrefix(rawLine.slice('+++ '.length), 'b/');
      }
    }

    const hasExplicitHeaderPaths = Boolean(renameFrom || renameTo || copyFrom || copyTo || hasMinusLine || hasPlusLine);
    const parsedHeader = hasExplicitHeaderPaths ? null : parseDiffGitHeaderLine(headerLine);
    if (!hasExplicitHeaderPaths && !parsedHeader) continue;

    const oldP = hasExplicitHeaderPaths
      ? (renameFrom ?? copyFrom ?? (hasMinusLine ? minusPath : null))
      : parsedHeader.oldPath;
    const newP = hasExplicitHeaderPaths
      ? (renameTo ?? copyTo ?? (hasPlusLine ? plusPath : null))
      : parsedHeader.newPath;
    const isRenameOrCopy = Boolean(renameFrom || renameTo || copyFrom || copyTo || (oldP && newP && normalizeMatchCase(oldP) !== normalizeMatchCase(newP)));
    const oldIn = oldP ? isPathInScope(oldP, normalizedScope) : true;
    const newIn = newP ? isPathInScope(newP, normalizedScope) : true;

    if (isRenameOrCopy && oldP && newP && oldIn !== newIn) {
      appendUniqueScopeGap(scopeGaps, {
        kind: copyFrom || copyTo ? 'cross_scope_copy' : 'cross_scope_rename',
        oldPath: oldP,
        newPath: newP,
        oldInScope: oldIn,
        newInScope: newIn,
        reason: oldIn ? 'target_out_of_scope' : 'source_out_of_scope',
      });
      continue;
    }

    if ((oldP || newP) && oldIn && newIn) {
      kept.push(sec);
    }
  }
  return kept.join('');
}
