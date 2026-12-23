// 共享工作区纯词法与双坐标换算模块：零 Node 内置依赖、零文件系统/进程副作用。
import {
  EXTENDED_DRIVE_RE,
  EXTENDED_UNC_RE,
  isNetworkPath,
  isPlainObject,
  isSameOrAncestorWin,
} from './primitives.mjs';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const FILE_URI_PREFIX_RE = /^file:\/\//i;
const WIN_INVALID_SLUG_CHARS_RE = /[\x00-\x1f\x7f\s<>:"/\\|?*]+/g;

export const MAX_PROJECT_ID_LEN = 128;
export const MAX_PROJECT_SLUG_LEN = 48;

export const GIT_STATES = Object.freeze([
  'git',
  'none',
  'unknown',
]);

function isWinPlatform(platform) {
  return platform === 'win32';
}

function looksLikeWinAbs(p) {
  return typeof p === 'string' && (WIN_DRIVE_ABS_RE.test(p) || EXTENDED_DRIVE_RE.test(p));
}

function effectiveWinMode(p, platform) {
  return isWinPlatform(platform) || looksLikeWinAbs(p);
}

function trimTrailingSeps(p, sep) {
  if (!p) return p;
  if (sep === '\\') {
    if (/^[A-Za-z]:\\$/.test(p)) return p;
    let out = p;
    while (out.length > 3 && out.endsWith('\\')) out = out.slice(0, -1);
    return out;
  }
  if (p === '/') return p;
  let out = p;
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function normalizePosixLexical(rawPath) {
  const unified = rawPath.replace(/\\/g, '/');
  const segments = unified.split('/');
  const resolved = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length > 0) resolved.pop();
      continue;
    }
    resolved.push(seg);
  }
  return `/${resolved.join('/')}`;
}

function normalizeWinLexical(rawPath) {
  const unified = rawPath.replace(/\//g, '\\');
  const drive = unified[0].toUpperCase();
  const rest = unified.slice(2);
  const segments = rest.split('\\');
  const resolved = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length > 0) resolved.pop();
      continue;
    }
    resolved.push(seg);
  }
  return resolved.length === 0 ? `${drive}:\\` : `${drive}:\\${resolved.join('\\')}`;
}

/**
 * 解码并规范化工作区绝对路径输入：
 * - 支持原生绝对路径与 file:// URI（仅限空主机或 localhost）；
 * - 去除 \\?\ 本地扩展盘符前缀，拒绝 UNC / 设备路径 / 非本地网络路径；
 * - 保留目录内空格与 >260 字符长路径，统一分隔符与尾斜杠；
 * - 不做任何文件系统访问（存在目录 realpath 由平台/引擎层补齐）。
 */
export function decodeWorkspaceInputPath(rawPath, { platform = process.platform } = {}) {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'invalid_type', message: '工作区路径必须为字符串。' };
  }
  if (rawPath.includes('\0') || CONTROL_CHAR_RE.test(rawPath)) {
    return { ok: false, reason: 'control_char', message: '工作区路径不能包含空字节或控制字符。' };
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty', message: '工作区路径不能为空。' };
  }
  if (trimmed.length > 4096) {
    return { ok: false, reason: 'too_long', message: '工作区路径长度不能超过 4096 字符。' };
  }

  let candidate = trimmed;
  let fromFileUri = false;
  if (FILE_URI_PREFIX_RE.test(candidate)) {
    fromFileUri = true;
    let parsedUrl;
    try {
      parsedUrl = new URL(candidate);
    } catch {
      return { ok: false, reason: 'invalid_uri', message: 'file:// 工作区 URI 格式非法。' };
    }
    if (parsedUrl.protocol !== 'file:') {
      return { ok: false, reason: 'invalid_uri', message: '仅支持 file:// 本地工作区 URI。' };
    }
    const host = (parsedUrl.hostname || '').toLowerCase();
    if (host !== '' && host !== 'localhost') {
      return { ok: false, reason: 'network', message: '拒绝非本地主机 file:// 工作区 URI。' };
    }
    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      return { ok: false, reason: 'invalid_uri', message: 'file:// 工作区 URI 百分号编码非法。' };
    }
    if (decodedPathname.includes('\0') || CONTROL_CHAR_RE.test(decodedPathname)) {
      return { ok: false, reason: 'control_char', message: '解码后的工作区路径包含非法控制字符。' };
    }
    if (/^\/[A-Za-z]:[\\/]/.test(decodedPathname)) {
      candidate = decodedPathname.slice(1);
    } else if (/^\/[A-Za-z]:$/.test(decodedPathname)) {
      candidate = `${decodedPathname.slice(1)}/`;
    } else {
      candidate = decodedPathname;
    }
  }

  if (EXTENDED_UNC_RE.test(candidate)) {
    return { ok: false, reason: 'network', message: '拒绝网络 UNC 路径。' };
  }
  const extMatch = candidate.match(EXTENDED_DRIVE_RE);
  if (extMatch) {
    candidate = extMatch[1];
  } else if (isNetworkPath(candidate)) {
    return { ok: false, reason: 'network', message: '拒绝网络共享或设备命名空间路径。' };
  }

  const winMode = isWinPlatform(platform) || WIN_DRIVE_ABS_RE.test(candidate);
  if (winMode) {
    if (!WIN_DRIVE_ABS_RE.test(candidate)) {
      return { ok: false, reason: 'not_absolute', message: '工作区路径必须为本地绝对路径或 file:// URI。' };
    }
    if (candidate.slice(2).includes(':')) {
      return { ok: false, reason: 'ads', message: '工作区路径禁止包含 NTFS ADS 冒号。' };
    }
    const normalized = trimTrailingSeps(normalizeWinLexical(candidate), '\\');
    return { ok: true, path: normalized, fromFileUri, winMode: true };
  }

  if (!candidate.startsWith('/')) {
    return { ok: false, reason: 'not_absolute', message: '工作区路径必须为绝对路径或 file:// URI。' };
  }
  const normalized = trimTrailingSeps(normalizePosixLexical(candidate), '/');
  return { ok: true, path: normalized, fromFileUri, winMode: false };
}

/**
 * 工作区比对折叠：Windows 普通卷折叠小写，POSIX 保持大小写敏感。
 */
export function foldPathForCompare(normPath, { platform = process.platform } = {}) {
  if (typeof normPath !== 'string') return '';
  if (!effectiveWinMode(normPath, platform)) return normPath;
  return trimTrailingSeps(normPath.replace(/\//g, '\\'), '\\').toLowerCase();
}

/**
 * 计算 checkoutKey（"git:" + normTop 或 "dir:" + normCwd）。
 */
export function computeCheckoutKey(normPath, { isGit = false, platform = process.platform } = {}) {
  const folded = foldPathForCompare(normPath, { platform });
  return `${isGit ? 'git' : 'dir'}:${folded}`;
}

/**
 * 词法归一化工作区 checkout 元数据（供 Store 与 Sidecar 共享单一真相源，零 I/O）。
 */
export function resolveWorkspaceCheckoutMeta(rawRoot, rawWs = null, { fallbackCwd = null } = {}) {
  const ws = rawWs && typeof rawWs === 'object' && !Array.isArray(rawWs) ? rawWs : null;
  const rawKey = typeof ws?.checkoutKey === 'string' && ws.checkoutKey.trim()
    ? ws.checkoutKey.trim()
    : null;
  const targetPath = typeof ws?.checkoutRoot === 'string' && ws.checkoutRoot.trim()
    ? ws.checkoutRoot.trim()
    : (typeof rawRoot === 'string' ? rawRoot.trim() : '');
  if (!targetPath) {
    return { ok: false, empty: true, message: '工作目录路径不能为空。' };
  }
  const explicitGitState =
    ws?.gitState === 'git' || ws?.gitState === 'none' || ws?.gitState === 'unknown'
      ? ws.gitState
      : null;
  const isGit = explicitGitState === 'git' || Boolean(rawKey && rawKey.toLowerCase().startsWith('git:'));
  const decodedTarget = decodeWorkspaceInputPath(targetPath);
  if (!decodedTarget.ok) {
    return { ok: false, empty: false, message: `工作目录路径非法：${decodedTarget.message}` };
  }
  const cwdSource = typeof fallbackCwd === 'string' && fallbackCwd.trim() ? fallbackCwd.trim() : null;
  const decodedCwd = cwdSource ? decodeWorkspaceInputPath(cwdSource) : decodedTarget;
  if (!decodedCwd.ok) {
    return { ok: false, empty: false, message: `工作目录路径非法：${decodedCwd.message}` };
  }
  const checkoutKey = rawKey
    ? (/^(?:git|dir):/i.test(rawKey)
        ? rawKey.toLowerCase()
        : computeCheckoutKey(rawKey, { isGit }))
    : computeCheckoutKey(decodedTarget.path, { isGit });
  const gitState = explicitGitState ?? (checkoutKey.startsWith('git:') ? 'git' : 'unknown');
  const cwdRel = typeof ws?.cwdRel === 'string'
    ? ws.cwdRel
    : (computeCwdRel(decodedTarget.path, decodedCwd.path) ?? '');
  return {
    ok: true,
    checkoutRoot: decodedTarget.path,
    cwd: decodedCwd.path,
    checkoutKey,
    gitState,
    explicitGitState,
    cwdRel,
  };
}

/**
 * 计算 repoKey（"git-common:" + normCommon；非 Git 为 null）。
 */
export function computeRepoKey(normCommonDir, { platform = process.platform } = {}) {
  if (typeof normCommonDir !== 'string' || normCommonDir.trim().length === 0) {
    return null;
  }
  return `git-common:${foldPathForCompare(normCommonDir, { platform })}`;
}

/**
 * 判断 parentNorm 是否等于或为 childNorm 的祖先目录。
 */
export function isSameOrAncestorPath(parentNorm, childNorm, { platform = process.platform } = {}) {
  if (typeof parentNorm !== 'string' || typeof childNorm !== 'string' || !parentNorm || !childNorm) {
    return false;
  }
  if (effectiveWinMode(parentNorm, platform) && effectiveWinMode(childNorm, platform)) {
    const p = trimTrailingSeps(parentNorm.replace(/\//g, '\\'), '\\');
    const c = trimTrailingSeps(childNorm.replace(/\//g, '\\'), '\\');
    return isSameOrAncestorWin(p, c);
  }
  const p = trimTrailingSeps(parentNorm.replace(/\\/g, '/'), '/');
  const c = trimTrailingSeps(childNorm.replace(/\\/g, '/'), '/');
  if (p === c) return true;
  const prefix = p.endsWith('/') ? p : `${p}/`;
  return c.startsWith(prefix);
}

/**
 * 判断两条规范化路径是否存在祖先/重叠关系。
 */
export function pathsOverlap(a, b, { platform = process.platform } = {}) {
  return (
    isSameOrAncestorPath(a, b, { platform }) ||
    isSameOrAncestorPath(b, a, { platform })
  );
}

/**
 * 计算 cwd 相对 checkoutRoot 的 POSIX 相对路径（根时返回 ""；若越界返回 null）。
 */
export function computeCwdRel(checkoutRoot, cwd, { platform = process.platform } = {}) {
  if (typeof checkoutRoot !== 'string' || typeof cwd !== 'string' || !checkoutRoot || !cwd) {
    return null;
  }
  if (!isSameOrAncestorPath(checkoutRoot, cwd, { platform })) {
    return null;
  }
  const winMode = effectiveWinMode(checkoutRoot, platform) && effectiveWinMode(cwd, platform);
  const sep = winMode ? '\\' : '/';
  const rootTrim = trimTrailingSeps(checkoutRoot.replace(/[/\\]/g, sep), sep);
  const cwdTrim = trimTrailingSeps(cwd.replace(/[/\\]/g, sep), sep);
  if (foldPathForCompare(rootTrim, { platform }) === foldPathForCompare(cwdTrim, { platform })) {
    return '';
  }
  const prefixLen = rootTrim.endsWith(sep) ? rootTrim.length : rootTrim.length + 1;
  return cwdTrim.slice(prefixLen).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/**
 * 将基于 cwd 的相对路径换算为基于 checkoutRoot 的相对路径。
 */
export function toCheckoutRelPath(relFromCwd, cwdRel = '') {
  const cleanRel = String(relFromCwd ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const cleanCwdRel = String(cwdRel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleanCwdRel) return cleanRel;
  if (!cleanRel) return cleanCwdRel;
  return `${cleanCwdRel}/${cleanRel}`;
}

/**
 * 将基于 checkoutRoot 的相对路径剥离 ${cwdRel}/ 换算为基于 cwd 的相对路径（不在 cwd 内返回 null）。
 */
export function toCwdRelPath(relFromCheckout, cwdRel = '', { platform = process.platform } = {}) {
  const cleanRel = String(relFromCheckout ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const cleanCwdRel = String(cwdRel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleanCwdRel) return cleanRel;
  const relCmp = isWinPlatform(platform) ? cleanRel.toLowerCase() : cleanRel;
  const cwdCmp = isWinPlatform(platform) ? cleanCwdRel.toLowerCase() : cleanCwdRel;
  if (relCmp === cwdCmp) return '';
  if (relCmp.startsWith(`${cwdCmp}/`)) {
    return cleanRel.slice(cleanCwdRel.length + 1);
  }
  return null;
}

/**
 * 判断两个工作区描述符的直写互斥域是否重叠：
 * - checkoutKey 相同必互斥；
 * - 任一方 gitState === 'unknown' 时按 gitProbeAnchor / checkoutRoot / cwd 做祖先重叠比对，避免 git/dir 切换分裂互斥桶。
 */
export function hasCheckoutOverlap(a, b, { platform = process.platform } = {}) {
  if (!a || !b) return false;
  const foldKey = (key) => {
    if (typeof key !== 'string' || !key) return '';
    return isWinPlatform(platform) ? key.toLowerCase() : key;
  };
  const keyA = foldKey(a.checkoutKey);
  const keyB = foldKey(b.checkoutKey);
  if (keyA && keyB && keyA === keyB) {
    return true;
  }
  const unknownA = a.gitState === 'unknown';
  const unknownB = b.gitState === 'unknown';
  if (unknownA || unknownB) {
    const anchorA = a.gitProbeAnchor || a.checkoutRoot || a.cwd || '';
    const anchorB = b.gitProbeAnchor || b.checkoutRoot || b.cwd || '';
    if (anchorA && anchorB && pathsOverlap(anchorA, anchorB, { platform })) {
      return true;
    }
  }
  return false;
}

/**
 * 从目录路径派生可读短名（用于展示 displayName）。
 */
export function workspaceDisplayName(dirPath, { platform = process.platform } = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return 'workspace';
  const winMode = effectiveWinMode(dirPath, platform);
  const sep = winMode ? '\\' : '/';
  const clean = trimTrailingSeps(dirPath.trim().replace(/[/\\]/g, sep), sep);
  if (winMode && /^[A-Za-z]:\\$/.test(clean)) return clean.slice(0, 2);
  if (!winMode && clean === '/') return '/';
  const idx = clean.lastIndexOf(sep);
  const base = idx >= 0 ? clean.slice(idx + 1) : clean;
  return base || 'workspace';
}

function sliceCodePoints(str, maxLen) {
  let out = '';
  for (const ch of str) {
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out;
}

/**
 * 由目录基名派生合法紧凑 projectId 词干（去非法字符、截断 <=48 字符，空名用 workspace）。
 */
export function deriveProjectIdSlug(dirPath, { platform = process.platform } = {}) {
  const base = workspaceDisplayName(dirPath, { platform });
  if (base === '/' || /^[A-Za-z]:$/.test(base)) {
    const drive = /^[A-Za-z]:$/.test(base) ? base[0].toLowerCase() : 'root';
    return drive === 'root' ? 'workspace' : `drive-${drive}`;
  }
  let cleaned = base
    .replace(WIN_INVALID_SLUG_CHARS_RE, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (cleaned.length > MAX_PROJECT_SLUG_LEN) {
    cleaned = sliceCodePoints(cleaned, MAX_PROJECT_SLUG_LEN).replace(/[-.]+$/g, '');
  }
  return cleaned || 'workspace';
}

/**
 * 在已有 ID 与旧别名集合（小写）基础上分配不冲突的紧凑 projectId（上限 128 字符）。
 */
export function allocateUniqueProjectId(baseSlug, usedIdsLower) {
  const used = usedIdsLower instanceof Set ? usedIdsLower : new Set();
  const safeBase = sliceCodePoints(String(baseSlug || '').trim() || 'workspace', MAX_PROJECT_ID_LEN) || 'workspace';
  if (!used.has(safeBase.toLowerCase())) {
    return safeBase;
  }
  for (let n = 2; n < 100_000; n += 1) {
    const suffix = `-${n}`;
    const prefix = sliceCodePoints(safeBase, Math.max(1, MAX_PROJECT_ID_LEN - suffix.length)).replace(/[-.]+$/g, '') || 'w';
    const candidate = `${prefix}${suffix}`;
    if (candidate.length <= MAX_PROJECT_ID_LEN && !used.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `workspace-${Date.now().toString(36)}`.slice(0, MAX_PROJECT_ID_LEN);
}
