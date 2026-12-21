// 纯 Windows 路径词法与规范化计算模块（零文件系统/进程/环境副作用）。
import path from 'node:path';
import { ContractError, ERROR_CODES } from './contract.mjs';
import {
  EXTENDED_DRIVE_RE,
  EXTENDED_UNC_RE,
  isNetworkPath,
} from './primitives.mjs';

export { isNetworkPath };

function failPath(code, message) {
  throw new ContractError(code, message);
}

/**
 * 规范化 Windows 路径：去除扩展前缀、解析相对段、统一盘符大写与末尾分隔符。
 */
export function normalizeWinPath(p) {
  if (typeof p !== 'string' || p.trim().length === 0 || p.includes('\0')) {
    failPath(ERROR_CODES.INVALID_INPUT, '路径必须为非空且不含空字节的字符串。');
  }
  let cleaned = p.trim();
  if (EXTENDED_UNC_RE.test(cleaned)) {
    cleaned = '\\\\' + cleaned.replace(EXTENDED_UNC_RE, '');
  } else {
    const driveMatch = cleaned.match(EXTENDED_DRIVE_RE);
    if (driveMatch) {
      cleaned = driveMatch[1];
    }
  }
  let resolved = path.win32.resolve(cleaned);
  if (/^[a-z]:/.test(resolved)) {
    resolved = resolved[0].toUpperCase() + resolved.slice(1);
  }
  const parsed = path.win32.parse(resolved);
  if (resolved.length > parsed.root.length && resolved.endsWith('\\')) {
    resolved = resolved.slice(0, -1);
  }
  return resolved;
}

/**
 * 判断规范化后的 Windows 路径 target 是否等于或位于 root 内部（大小写不敏感，兼容盘符根）。
 */
export function isWithinRootWin(target, root) {
  const t = target.toLowerCase();
  const r = root.toLowerCase();
  if (t === r) {
    return true;
  }
  const prefix = r.endsWith('\\') ? r : `${r}\\`;
  return t.startsWith(prefix);
}
