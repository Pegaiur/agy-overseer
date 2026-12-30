// packages/platform/src/path-lexical.ts — 零内部依赖词法路径规范化与 UNC / 设备路径 / NTFS ADS 守卫

import path from 'node:path';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';

const EXTENDED_LOCAL_DRIVE_PATH_RE = /^\\\\\?\\[A-Za-z]:[\\/]/;
const EXTENDED_LOCAL_DRIVE_PREFIX_RE = /^\\\\\?\\[A-Za-z]:/;
const UNC_EXTENDED_PREFIX_RE = /^\/{2,}[?.]\/+UNC(?:\/|$)/i;
const DEVICE_PREFIX_RE = /^\/{2,}[?.](?:\/|$)/;

export type UnsafeLocalPathReason = 'unc_or_network_path' | 'device_path' | 'ntfs_ads';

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

  const rawDriveMatch = /^([a-zA-Z]):(\/.*)?$/.exec(text);
  if (rawDriveMatch) {
    const drive = rawDriveMatch[1]!.toUpperCase();
    const rawRest = rawDriveMatch[2] ?? '/';
    const normRest = path.posix.normalize(rawRest);
    const trimmedRest = normRest.length > 1 ? normRest.replace(/\/+$/, '') : normRest;
    return `${drive}:${trimmedRest}`;
  }

  let normalized = path.posix.normalize(text);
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

/** 判断原始路径是否为合法 Win32 扩展本地盘符路径（如 `\\?\C:\repo`）。 */
export function isExtendedLocalDrivePath(rawPath: string): boolean {
  return EXTENDED_LOCAL_DRIVE_PATH_RE.test(rawPath.trim());
}

/** 判断原始路径是否为 UNC 或网络路径（精准放行合法扩展本地路径 `\\?\C:\...` 与本地 `file:///` / `file://localhost/`）。 */
export function isUncOrNetworkPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  if (EXTENDED_LOCAL_DRIVE_PATH_RE.test(trimmed)) return false;

  const slash = trimmed.replaceAll('\\', '/');
  if (UNC_EXTENDED_PREFIX_RE.test(slash)) return true;

  if (/^file:\/\//i.test(slash)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      if (host !== '' && host !== 'localhost') return true;
      return parsed.pathname.startsWith('//');
    } catch {
      return /^file:\/\/[^/]/i.test(slash) || /^file:\/\/\/\//i.test(slash);
    }
  }

  if (DEVICE_PREFIX_RE.test(slash)) {
    return false;
  }

  return slash.startsWith('//');
}

/** 判断原始路径是否为 Windows 设备命名空间路径（`\\.\...` 或非合法盘符/UNC 的 `\\?\...`、`//?/...`）。 */
export function isDevicePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  if (EXTENDED_LOCAL_DRIVE_PATH_RE.test(trimmed)) return false;

  const slash = trimmed.replaceAll('\\', '/');
  if (UNC_EXTENDED_PREFIX_RE.test(slash)) return false;
  return DEVICE_PREFIX_RE.test(slash);
}

/** 从本地 file:// URI（file:/// 或 file://localhost/）词法解包本地路径以供 ADS 检测。 */
function unwrapLocalFileUriPath(rawUri: string): string {
  try {
    const parsed = new URL(rawUri);
    let decoded = parsed.pathname;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // 保留原始 pathname 供后续检测
    }
    if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(decoded)) {
      return decoded.slice(1);
    }
    return decoded;
  } catch {
    const stripped = rawUri.replace(/^file:\/\/(?:localhost)?/i, '');
    let decoded = stripped;
    try {
      decoded = decodeURIComponent(stripped);
    } catch {
      // 保留原始串
    }
    if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(decoded)) {
      return decoded.slice(1);
    }
    return decoded;
  }
}

/**
 * 纯词法检测 NTFS 备用数据流（ADS）语法：
 * - 若输入为本地 `file://` URI（`file:///` 或 `file://localhost/`），先词法解包并百分号还原为本地路径后再检测，避免把 `file:` 误判为 ADS 或漏检跨平台 `file:///C:/repo%3Aads`；
 * - 剥离合法扩展本地盘符前缀 `\\?\` 后，若以 `[A-Za-z]:` 开头，首盘符 `:` 后再出现 `:` 一律拒收（跨平台均生效）；
 * - 否则仅在 `win32` 平台拦截任何 `:`，非 `win32` 含 `:` 的纯 POSIX 路径放行。
 */
export function hasNtfsAdsSyntax(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  const unwrapped =
    /^file:\/\//i.test(trimmed) && !isUncOrNetworkPath(trimmed)
      ? unwrapLocalFileUriPath(trimmed)
      : trimmed;
  const target = EXTENDED_LOCAL_DRIVE_PREFIX_RE.test(unwrapped)
    ? unwrapped.slice(4)
    : unwrapped;
  if (/^[A-Za-z]:/.test(target)) {
    return target.slice(2).includes(':');
  }
  return platform === 'win32' && target.includes(':');
}

/** 分类检测本地路径安全风险（UNC/网络路径、Windows 设备路径、NTFS ADS）；合法本地路径返回 null。 */
export function classifyUnsafeLocalPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): UnsafeLocalPathReason | null {
  if (isUncOrNetworkPath(rawPath)) return 'unc_or_network_path';
  if (isDevicePath(rawPath)) return 'device_path';
  if (hasNtfsAdsSyntax(rawPath, platform)) return 'ntfs_ads';
  return null;
}

/** 强断言本地路径不含 UNC、Windows 设备路径或 NTFS ADS；违规立即 Fail-Closed 抛 INVALID_INPUT。 */
export function assertSafeLocalPath(
  rawPath: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly fieldName?: string;
    readonly reasonOverride?: string;
  } = {},
): string {
  const reason = classifyUnsafeLocalPath(rawPath, options.platform);
  if (reason !== null) {
    const field = options.fieldName ?? 'path';
    const label =
      reason === 'unc_or_network_path'
        ? 'UNC 或网络路径'
        : reason === 'device_path'
          ? 'Windows 设备路径'
          : 'NTFS 备用数据流（ADS）路径';
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${field} 禁止使用${label}：${rawPath}`,
      { reason: options.reasonOverride ?? reason },
    );
  }
  return rawPath;
}

/** 判断字符串是否符合目标平台的本机绝对本地路径语法（且不含 UNC/设备/ADS）。 */
export function isNativeAbsoluteLocalPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  if (classifyUnsafeLocalPath(trimmed, platform) !== null) return false;
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(trimmed) || EXTENDED_LOCAL_DRIVE_PATH_RE.test(trimmed);
  }
  return trimmed.startsWith('/') && !trimmed.startsWith('//');
}
