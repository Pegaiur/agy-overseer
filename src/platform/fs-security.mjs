// 常规本地文件系统 I/O、有界读写、原子写、配置互斥锁与 Worker 环境黑名单清洗模块（零 ACL/icacls/重解析点禁令）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ContractError, ERROR_CODES, normalizeRelPath } from '../shared/contract.mjs';
import {
  isNetworkPath,
  isWithinRootWin,
  normalizeWinPath,
} from '../shared/paths.mjs';
import { EXTENDED_DRIVE_RE, MAX_FROZEN_ADDED_FILE_BYTES, isPlainObject } from '../shared/primitives.mjs';
import { decodeWorkspaceInputPath, foldPathForCompare } from '../shared/workspace.mjs';

const DEFAULT_WINDOWS_SYSTEM_ROOT = 'C:\\Windows';
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const EXTENDED_LOCAL_PREFIX_RE = /^[/\\]{2}\?[/\\]/;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * 统一本地绝对路径纯词法判定（Windows 下支持盘符与 \\?\X:\ 扩展盘符，禁空字节、拒网络路径、默认拒绝 ADS 冒号）。
 */
export function isLocalAbsolutePath(rawPath, { rejectAds = true, platform = process.platform } = {}) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return false;
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || isNetworkPath(rawPath) || isNetworkPath(trimmed)) {
    return false;
  }
  const driveMatch = trimmed.match(EXTENDED_DRIVE_RE);
  const cleaned = driveMatch ? driveMatch[1] : trimmed;
  if (platform === 'win32') {
    if (!WIN_DRIVE_ABS_RE.test(cleaned)) {
      return false;
    }
    if (rejectAds && cleaned.slice(2).includes(':')) {
      return false;
    }
    return true;
  }
  return path.posix.isAbsolute(cleaned);
}

/**
 * 统一本地盘符绝对 .exe 路径纯词法校验（拒空字节、网络路径、非盘符绝对、ADS 冒号、非 .exe 扩展名）。
 */
export function isLocalAbsoluteExePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return false;
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || isNetworkPath(rawPath) || isNetworkPath(trimmed)) {
    return false;
  }
  return WIN_DRIVE_ABS_RE.test(trimmed) && !trimmed.slice(2).includes(':') && /\.exe$/i.test(trimmed);
}

/**
 * 严格可执行候选/配置路径纯词法校验：拒空字节、网络路径、\\?\X:\ 扩展前缀与 ADS 冒号；保留 .exe/.cmd/.bat 等常规绝对路径。
 */
export function isStrictCandidatePath(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || filePath.includes('\0')) {
    return false;
  }
  const trimmed = filePath.trim();
  if (trimmed.length === 0 || isNetworkPath(filePath) || isNetworkPath(trimmed)) {
    return false;
  }
  if (platform === 'win32') {
    return WIN_DRIVE_ABS_RE.test(trimmed) && !trimmed.slice(2).includes(':');
  }
  return path.posix.isAbsolute(trimmed);
}

/**
 * 统一本地 Windows 路径词法校验与规范化（复用 src/shared/paths.mjs 原语）。
 */
export function normalizeLocalWinPathLexical(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    return { ok: false, reason: 'empty_or_invalid' };
  }
  const trimmed = rawPath.trim();
  if (isNetworkPath(rawPath) || isNetworkPath(trimmed)) {
    return { ok: false, reason: 'network' };
  }
  const cleaned = EXTENDED_LOCAL_PREFIX_RE.test(trimmed) ? trimmed.slice(4) : trimmed;
  if (cleaned.split(/[/\\]+/).includes('..')) {
    return { ok: false, reason: 'traversal' };
  }
  if (!WIN_DRIVE_ABS_RE.test(cleaned)) {
    return { ok: false, reason: 'not_local_abs' };
  }
  if (cleaned.slice(2).includes(':')) {
    return { ok: false, reason: 'ads' };
  }
  let normalized;
  try {
    normalized = normalizeWinPath(cleaned);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (isNetworkPath(normalized)) {
    return { ok: false, reason: 'network' };
  }
  return { ok: true, cleaned, normalized };
}

/**
 * 大小写不敏感读取环境变量非空值（trim 后为空视作未设置）。
 */
export function readEnvValueCaseInsensitive(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string' && env[name].trim().length > 0) {
    return env[name].trim();
  }
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string' && v.trim().length > 0) {
      return v.trim();
    }
  }
  return '';
}

/**
 * 解析 Windows 系统目录（大小写不敏感读取 SystemRoot/WINDIR，纯词法校验）：仅接受本地盘符绝对路径且非网络/UNC 路径，否则回落 C:\Windows。
 */
export function resolveWindowsSystemRoot(env = process.env) {
  const raw = readEnvValueCaseInsensitive(env, 'SystemRoot')
    || readEnvValueCaseInsensitive(env, 'WINDIR')
    || DEFAULT_WINDOWS_SYSTEM_ROOT;
  if (typeof raw === 'string' && !raw.includes('\0')) {
    const trimmed = raw.trim();
    if (WIN_DRIVE_ABS_RE.test(trimmed) && !isNetworkPath(trimmed)) {
      try {
        return normalizeWinPath(trimmed);
      } catch {
        return DEFAULT_WINDOWS_SYSTEM_ROOT;
      }
    }
  }
  return DEFAULT_WINDOWS_SYSTEM_ROOT;
}

/**
 * 常规 realpath 解析：优先 realpathSync.native，在 Windows 沙盒 EPERM/EACCES 时回落 realpathSync。
 */
export function realpathSafe(targetPath, { fsImpl = fs } = {}) {
  if (typeof fsImpl?.realpathSync?.native === 'function') {
    try {
      return fsImpl.realpathSync.native(targetPath);
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') {
        throw err;
      }
    }
  }
  return fsImpl.realpathSync(targetPath);
}

/**
 * 常规解析已存在的本地目录（允许 symlink / Junction / 8.3 短名，仅拒网络路径与非目录）。
 */
export function resolveRealLocalDir(rawPath, { fsImpl = fs, platform = process.platform } = {}) {
  const decoded = decodeWorkspaceInputPath(rawPath, { platform });
  if (!decoded.ok) {
    return {
      ok: false,
      reason: decoded.reason === 'network' ? 'network' : decoded.reason === 'empty' ? 'empty' : 'invalid',
      normalized: null,
      message: decoded.message,
    };
  }
  const norm = decoded.path;
  let st;
  try {
    st = fsImpl.statSync(norm);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, reason: 'missing', normalized: norm, message: `目录不存在：${norm}` };
    }
    return { ok: false, reason: 'unreadable', errno: err?.code || null, normalized: norm, message: `无法访问目录：${norm}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, reason: 'not_dir', normalized: norm, message: `路径不是目录：${norm}` };
  }
  let realRaw;
  try {
    realRaw = realpathSafe(norm, { fsImpl });
  } catch {
    realRaw = norm;
  }
  const realDecoded = decodeWorkspaceInputPath(realRaw, { platform });
  if (!realDecoded.ok) {
    return {
      ok: false,
      reason: realDecoded.reason === 'network' ? 'network' : 'invalid',
      normalized: norm,
      message: realDecoded.message,
    };
  }
  return { ok: true, path: realDecoded.path, normalized: norm };
}

/**
 * 规范化并按需创建插件数据目录（仅由宿主注入 --plugin-data / PLUGIN_DATA，无固定桌面根硬编码与 ACL 校验）。
 */
export function normalizeLocalDataDir(rawPath, { ensureDir = false, platform = process.platform, fsImpl = fs } = {}) {
  const decoded = decodeWorkspaceInputPath(rawPath, { platform });
  if (!decoded.ok) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `插件数据目录路径非法：${decoded.message || String(rawPath ?? '')}`,
    );
  }
  const norm = decoded.path;
  if (ensureDir) {
    fsImpl.mkdirSync(norm, { recursive: true });
    const st = fsImpl.statSync(norm);
    if (!st.isDirectory()) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `插件数据目录不是有效目录：${norm}`);
    }
    try {
      const real = decodeWorkspaceInputPath(realpathSafe(norm, { fsImpl }), { platform });
      if (real.ok) return real.path;
    } catch {}
  }
  return norm;
}

/**
 * 校验相对路径安全且位于目标根目录内部（允许祖先 symlink / Junction / 8.3 短名）。
 */
export function assertRelativeSafePath(rel, projectRoot, { fsImpl = fs, platform = process.platform } = {}) {
  const rootCheck = resolveRealLocalDir(projectRoot, { fsImpl, platform });
  if (!rootCheck.ok) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, rootCheck.message || `项目根目录不可用：${String(projectRoot ?? '')}`);
  }
  const normalizedRel = normalizeRelPath(rel, 'rel');
  const isWin = /^[A-Za-z]:[\\/]/.test(rootCheck.path);
  const pathApi = isWin ? path.win32 : path.posix;
  const candidate = pathApi.join(rootCheck.path, ...normalizedRel.split('/'));
  const normCandidate = isWin ? normalizeWinPath(candidate) : path.posix.normalize(candidate);
  const inside = isWin
    ? isWithinRootWin(normCandidate, rootCheck.path)
    : normCandidate === rootCheck.path || normCandidate.startsWith(`${rootCheck.path.replace(/\/+$/, '')}/`);
  if (!inside) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `相对路径越界：${normalizedRel}`);
  }
  return {
    normalizedRel,
    resolvedPath: normCandidate,
    realRoot: rootCheck.path,
  };
}

/**
 * 常规有界二进制文件读取（零 ACL / 身份锁 / 硬链接拦截）。
 */
export function readBoundedFileSync({ targetPath, maxBytes = null, fsImpl = fs } = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0 || targetPath.includes('\0')) {
    return { ok: false, reason: 'invalid' };
  }
  if (isNetworkPath(targetPath)) {
    return { ok: false, reason: 'network' };
  }
  let fd;
  try {
    fd = fsImpl.openSync(targetPath, 'r');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, reason: 'missing', errno: err.code };
    }
    return { ok: false, reason: 'unreadable', errno: err?.code || null };
  }
  try {
    const st = fsImpl.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: 'not_file' };
    }
    const fileSize = st.size;
    if (maxBytes === null || maxBytes === undefined) {
      return { ok: true, fileSize, stat: st, buffer: Buffer.alloc(0) };
    }
    const cap = Math.max(0, Math.floor(maxBytes));
    const toRead = Math.min(fileSize, cap);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fsImpl.readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      ok: true,
      fileSize,
      stat: st,
      truncated: fileSize > cap,
      buffer: offset === toRead ? buf : buf.subarray(0, offset),
    };
  } catch (err) {
    return { ok: false, reason: 'unreadable', errno: err?.code || null };
  } finally {
    try { fsImpl.closeSync(fd); } catch {}
  }
}

/**
 * 严格 UTF-8 有界文本读取（拒绝超限截断、NUL 二进制与非法 UTF-8；允许 symlink / Junction / 硬链接）。
 */
export function readBoundedTextFileStrict({ targetPath, maxBytes = 10 * 1024 * 1024, fsImpl = fs } = {}) {
  const raw = readBoundedFileSync({ targetPath, maxBytes, fsImpl });
  if (!raw.ok) return raw;
  if (raw.truncated) {
    return { ok: false, reason: 'truncated', fileSize: raw.fileSize };
  }
  if (raw.buffer.includes(0)) {
    return { ok: false, reason: 'binary', fileSize: raw.fileSize };
  }
  try {
    const text = STRICT_UTF8_DECODER.decode(raw.buffer);
    return { ok: true, text, fileSize: raw.fileSize, stat: raw.stat };
  } catch {
    return { ok: false, reason: 'invalid_utf8', fileSize: raw.fileSize };
  }
}

/**
 * 常规有界 JSON 文件读取（ENOENT 在 allowMissing=true 时返回 { ok: false, reason: 'missing' }）。
 */
export function readJsonFileSafe(
  filePath,
  { maxBytes = 1024 * 1024, allowMissing = true, fsImpl = fs } = {},
) {
  const raw = readBoundedTextFileStrict({ targetPath: filePath, maxBytes, fsImpl });
  if (!raw.ok) {
    if (raw.reason === 'missing' && allowMissing) {
      return { ok: false, reason: 'missing', errno: raw.errno || 'ENOENT' };
    }
    if (raw.reason === 'not_file') {
      return { ok: false, reason: 'invalid_file' };
    }
    if (raw.reason === 'truncated') {
      return { ok: false, reason: 'too_large', fileSize: raw.fileSize };
    }
    return { ok: false, reason: 'unreadable', errno: raw.errno || null };
  }
  try {
    const data = JSON.parse(raw.text);
    return { ok: true, data, fileSize: raw.fileSize, stat: raw.stat };
  } catch {
    return { ok: false, reason: 'corrupt_json' };
  }
}

/**
 * 常规原子 JSON 写入（临时文件 wx 创建 -> 写入 -> rename 替换，失败清理临时文件；零 ACL 校验）。
 */
export function writeJsonAtomic(filePath, value, { fsImpl = fs } = {}) {
  const dir = path.dirname(filePath);
  if (typeof fsImpl.mkdirSync === 'function') {
    fsImpl.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  let fd = null;
  try {
    fd = fsImpl.openSync(tmpPath, 'wx', 0o600);
    fsImpl.writeFileSync(fd, payload, 'utf8');
    fsImpl.closeSync(fd);
    fd = null;
    fsImpl.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try { fsImpl.closeSync(fd); } catch {}
    }
    try { fsImpl.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/**
 * 轻量独占配置文件锁（基于 openSync('wx')，竞争失败立即抛 BUSY，绝不按 PID 强拆锁）。
 */
export function acquireConfigWriteLock(dataDir, { fsImpl = fs, stderr = process.stderr } = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '配置锁目录不能为空。');
  }
  if (typeof fsImpl.mkdirSync === 'function') {
    fsImpl.mkdirSync(dataDir, { recursive: true });
  }
  const lockPath = path.join(dataDir, '.config-write.lock');
  let fd;
  try {
    fd = fsImpl.openSync(lockPath, 'wx', 0o600);
    if (typeof fsImpl.writeSync === 'function') {
      try {
        fsImpl.writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
      } catch {}
    }
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw new ContractError(
        ERROR_CODES.BUSY,
        '另一本机配置操作正在执行或上次异常退出残留写锁，已拒绝并发写入（确认无并发配置进程后可清理数据目录内 .config-write.lock）。',
      );
    }
    throw new ContractError(ERROR_CODES.UNSUPPORTED, `无法获取配置独占写锁（${err?.code || 'IO_ERROR'}）。`);
  }

  let released = false;
  return {
    lockPath,
    release() {
      if (released) return { ok: true };
      released = true;
      try {
        fsImpl.closeSync(fd);
      } catch {}
      try {
        fsImpl.unlinkSync(lockPath);
        return { ok: true };
      } catch (err) {
        if (err?.code === 'ENOENT') return { ok: true };
        stderr?.write?.(`[ctl] 警告：释放配置写锁失败（errno=${err?.code || 'UNKNOWN'}），若后续提示 BUSY 请人工核查并清理 .config-write.lock。\n`);
        return { ok: false, errno: err?.code || null };
      }
    },
  };
}

/**
 * 在配置独占写锁保护下执行临界区函数，结束后无论成败均释放锁。
 */
export async function withConfigWriteLock(dataDir, fn, { fsImpl = fs, stderr = process.stderr } = {}) {
  const lock = acquireConfigWriteLock(dataDir, { fsImpl, stderr });
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/**
 * 常量时间 UTF-8 字符串相等比对（防时序探测，供 IPC 与 peer-ask 共用）。
 */
export function safeEqualUtf8(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 校验 runId 是否为安全的单段目录名。
 */
export function isSafeRunIdSegment(runId) {
  return (
    typeof runId === 'string' &&
    runId.length > 0 &&
    runId.trim() === runId &&
    runId !== '.' &&
    runId !== '..' &&
    !/[/\\:\0]/.test(runId)
  );
}

/**
 * 校验归档产物文件名是否与请求类型匹配（report 仅放行顶层 .md，diff 仅放行 diff.patch）。
 */
export function isAllowedArtifactLeaf(kind, leafName) {
  if (
    typeof leafName !== 'string' ||
    leafName.length === 0 ||
    leafName === '.' ||
    leafName === '..' ||
    /[/\\:\0]/.test(leafName)
  ) {
    return false;
  }
  const lower = leafName.toLowerCase();
  if (kind === 'diff') {
    return lower === 'diff.patch';
  }
  return lower.endsWith('.md') && lower.length > 3;
}

/**
 * 跳过缓冲区头部最多 3 个孤立的 UTF-8 续字节（0x80..0xBF），返回对齐后的起始偏移。
 */
export function trimIncompleteUtf8Head(buffer) {
  let start = 0;
  while (start < buffer.length && start < 3 && (buffer[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return start;
}

/**
 * 若按字节前缀读取且尚未到达文件末尾（流总长未知时传 Infinity），
 * 仅丢弃截断处合法但尚不完整的 UTF-8 多字节尾序列；保留非法前缀供后续严格解码器识别。
 */
export function trimIncompleteUtf8Tail(buffer, totalRead, totalBytes) {
  let validLen = totalRead;
  if (totalRead < totalBytes && validLen > 0) {
    let leadIdx = validLen - 1;
    let contCount = 0;
    while (leadIdx >= 0 && contCount < 3 && (buffer[leadIdx] & 0xc0) === 0x80) {
      leadIdx -= 1;
      contCount += 1;
    }
    if (leadIdx >= 0) {
      const lead = buffer[leadIdx];
      let expected = 1;
      if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
      else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
      else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
      const actual = validLen - leadIdx;
      if (expected > 1 && actual < expected) {
        let validPrefix = true;
        if (actual >= 2) {
          const b1 = buffer[leadIdx + 1];
          if (lead === 0xe0 && b1 < 0xa0) validPrefix = false;
          else if (lead === 0xed && b1 > 0x9f) validPrefix = false;
          else if (lead === 0xf0 && b1 < 0x90) validPrefix = false;
          else if (lead === 0xf4 && b1 > 0x8f) validPrefix = false;
        }
        if (validPrefix && totalBytes - leadIdx >= expected) {
          validLen = leadIdx;
        }
      }
    }
  }
  return validLen;
}

function isInsideDirWin(candidatePath, baseDir) {
  if (!candidatePath || !baseDir) return false;
  try {
    return isWithinRootWin(normalizeWinPath(candidatePath), normalizeWinPath(baseDir));
  } catch {
    return false;
  }
}

/**
 * 核验并返回归档目录内的授权产物绝对路径（兼容祖先目录 symlink/Junction/8.3 短名并拦截越界与 UNC）。
 */
export function resolveAuthorizedArtifactPathForDir(resolvedRunsDir, runId, targetPath, kind) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    return null;
  }
  if (targetPath.includes('\0') || isNetworkPath(targetPath) || isNetworkPath(targetPath.trim())) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径非法，已拒绝读取。');
  }

  if (resolvedRunsDir) {
    if (!isLocalAbsolutePath(targetPath)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径非法或越界，已拒绝读取。');
    }
    if (!isSafeRunIdSegment(runId)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '运行归档目录标识非法，已拒绝读取。');
    }
    const trimmedTarget = targetPath.trim();
    const cleanedForLex = trimmedTarget.replace(/^[/\\]{2}\?[/\\](?=[a-zA-Z]:[/\\])/, '');
    if (cleanedForLex.split(/[/\\]+/).includes('..') || cleanedForLex.slice(2).includes(':')) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径非法或越界，已拒绝读取。');
    }

    const normTarget = normalizeWinPath(trimmedTarget);
    const leafName = path.win32.basename(normTarget);
    if (!isAllowedArtifactLeaf(kind, leafName)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物文件名与类型不符，已拒绝读取。');
    }

    const lexicalRunsDir = normalizeWinPath(resolvedRunsDir);
    const lexicalExpectedRunDir = normalizeWinPath(path.win32.join(lexicalRunsDir, runId));
    let runsDirExists = true;
    let realRunsDir = lexicalRunsDir;
    try {
      const rr = realpathSafe(resolvedRunsDir);
      if (isNetworkPath(rr)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, '运行归档根目录解析为网络路径，已拒绝读取。');
      }
      realRunsDir = normalizeWinPath(rr);
    } catch (err) {
      if (err instanceof ContractError) throw err;
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        runsDirExists = false;
      }
    }

    const expectedRunDir = normalizeWinPath(path.win32.join(realRunsDir, runId));
    let runDirExists = runsDirExists;
    let realExpectedRunDir = expectedRunDir;
    if (runsDirExists) {
      try {
        const rrd = realpathSafe(expectedRunDir);
        if (isNetworkPath(rrd)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, '运行归档目录解析为网络路径，已拒绝读取。');
        }
        realExpectedRunDir = normalizeWinPath(rrd);
      } catch (err) {
        if (err instanceof ContractError) throw err;
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          runDirExists = false;
        }
      }
    }

    if (!runDirExists) {
      if (!isInsideDirWin(normTarget, expectedRunDir) && !isInsideDirWin(normTarget, lexicalExpectedRunDir)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径越界，已拒绝读取。');
      }
      return null;
    }

    let candidatePath = normTarget;
    if (!isInsideDirWin(normTarget, realExpectedRunDir)) {
      const parentDir = normalizeWinPath(path.win32.dirname(normTarget));
      let realParent = null;
      try {
        realParent = normalizeWinPath(realpathSafe(parentDir));
      } catch {
        realParent = null;
      }
      if (realParent && foldPathForCompare(realParent) === foldPathForCompare(realExpectedRunDir)) {
        candidatePath = normalizeWinPath(path.win32.join(realExpectedRunDir, leafName));
      } else {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径越界，已拒绝读取。');
      }
    }

    let rawRealTarget;
    try {
      rawRealTarget = realpathSafe(candidatePath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
      throw err;
    }
    if (isNetworkPath(rawRealTarget)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径解析为网络路径，已拒绝读取。');
    }
    const realTarget = normalizeWinPath(rawRealTarget);
    if (
      isNetworkPath(realTarget) ||
      foldPathForCompare(normalizeWinPath(path.win32.dirname(realTarget))) !== foldPathForCompare(realExpectedRunDir) ||
      !isAllowedArtifactLeaf(kind, path.win32.basename(realTarget))
    ) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径越界，已拒绝读取。');
    }
    return realTarget;
  }

  let rawRealTarget;
  try {
    rawRealTarget = realpathSafe(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
  if (isNetworkPath(rawRealTarget)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '产物路径解析为网络路径，已拒绝读取。');
  }
  return normalizeWinPath(rawRealTarget);
}

export const STRIP_CODEX_ENV_RE = /^(ANTIGRAVITY_|PLUGIN_DATA$|PLUGIN_ROOT$)/i;

/**
 * 判定是否为需要剔除的 Worker/Codex 子进程环境变量键（黑名单清洗，保留代理/证书/工具链变量）。
 */
export function shouldStripWorkerEnvKey(key) {
  return (
    /^ANTIGRAVITY_CSRF_TOKEN$/i.test(key) ||
    /^ANTIGRAVITY_LS_ADDRESS$/i.test(key) ||
    /^PLUGIN_/i.test(key) ||
    STRIP_CODEX_ENV_RE.test(key) ||
    /^AGY_OVERSEER_WORKER_ROLE$/i.test(key)
  );
}

/**
 * 构造 Worker/探针子进程环境：黑名单剔除宿主敏感变量（保留代理/证书/工具链变量），并注入 AGY_OVERSEER_WORKER_ROLE（默认 acp）。
 */
export function buildWorkerEnv(baseEnv = process.env, role = 'acp') {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value !== 'string') continue;
    if (shouldStripWorkerEnvKey(key)) continue;
    out[key] = value;
  }
  out.AGY_OVERSEER_WORKER_ROLE = role;
  return out;
}

const COMPARE_CHUNK_BYTES = 64 * 1024;
const MAX_FROZEN_MANIFEST_BYTES = 256 * 1024;

function sortedUniqueStrings(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter((s) => typeof s === 'string' && s.length > 0))].sort();
}

function sameStringArray(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 逐字节分块比较两个普通文件是否完全一致（仅使用同步 fd 句柄，不加载全文到内存）。
 */
export function areFilesByteEqual(pathA, pathB, { chunkBytes = COMPARE_CHUNK_BYTES, fsImpl = fs } = {}) {
  let fdA;
  let fdB;
  try {
    fdA = fsImpl.openSync(pathA, 'r');
    fdB = fsImpl.openSync(pathB, 'r');
    const stA = fsImpl.fstatSync(fdA);
    const stB = fsImpl.fstatSync(fdB);
    if (!stA.isFile() || !stB.isFile()) {
      return { comparable: false, reason: 'not_file' };
    }
    if (stA.size !== stB.size) {
      return { comparable: true, equal: false };
    }
    if (stA.size === 0) {
      return { comparable: true, equal: true };
    }
    const bufA = Buffer.allocUnsafe(Math.min(chunkBytes, stA.size));
    const bufB = Buffer.allocUnsafe(Math.min(chunkBytes, stB.size));
    let offset = 0;
    while (offset < stA.size) {
      const want = Math.min(chunkBytes, stA.size - offset);
      const nA = fsImpl.readSync(fdA, bufA, 0, want, offset);
      const nB = fsImpl.readSync(fdB, bufB, 0, want, offset);
      if (nA !== nB || nA <= 0) {
        return { comparable: false, reason: 'short_read' };
      }
      if (!bufA.subarray(0, nA).equals(bufB.subarray(0, nB))) {
        return { comparable: true, equal: false };
      }
      offset += nA;
    }
    return { comparable: true, equal: true };
  } catch {
    return { comparable: false, reason: 'compare_io_error' };
  } finally {
    if (fdA !== undefined) {
      try { fsImpl.closeSync(fdA); } catch {}
    }
    if (fdB !== undefined) {
      try { fsImpl.closeSync(fdB); } catch {}
    }
  }
}

/**
 * 规范化归档目标绝对路径：复用 normalizeLocalWinPathLexical 拒绝空字节/网络/.. /ADS，
 * 同时保留末段尾随空白（如 'a.txt ' 或 'a.txt\u3000'），避免与无空格文件名碰撞。
 */
function normalizeArchiveTargetPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    return { ok: false, reason: 'invalid_path' };
  }
  const lex = normalizeLocalWinPathLexical(rawPath);
  if (!lex.ok) {
    return { ok: false, reason: lex.reason === 'network' ? 'outside' : lex.reason };
  }
  let cleaned = rawPath.trimStart();
  if (EXTENDED_LOCAL_PREFIX_RE.test(cleaned)) {
    cleaned = cleaned.slice(4);
  }
  let resolved = path.win32.resolve(cleaned);
  if (/^[a-z]:/.test(resolved)) {
    resolved = resolved[0].toUpperCase() + resolved.slice(1);
  }
  const parsed = path.win32.parse(resolved);
  if (resolved.length > parsed.root.length && resolved.endsWith('\\')) {
    resolved = resolved.slice(0, -1);
  }
  return { ok: true, normalized: resolved };
}

/**
 * 锚定归档目录内的目标文件相对坐标（单一真相源）：
 * - 拒绝空字节、网络/UNC、越界 ..、ADS 冒号及末段不匹配；
 * - 兼容 Windows 8.3 短名、symlink 与 Junction 祖先目录（统一经 realpathSafe 解析比对）。
 */
export function resolveAnchoredArchiveTarget({
  realArchiveDir,
  rawTargetPath,
  expectedRelParts,
  fsImpl = fs,
}) {
  if (!Array.isArray(expectedRelParts) || expectedRelParts.length === 0) {
    return { ok: false, reason: 'invalid_path' };
  }
  const rawNorm = normalizeArchiveTargetPath(rawTargetPath);
  if (!rawNorm.ok) {
    return rawNorm;
  }
  const normRaw = rawNorm.normalized;
  const normArchiveDir = normalizeWinPath(realArchiveDir);
  const expectedPath = path.win32.join(normArchiveDir, ...expectedRelParts);
  if (normRaw.toLowerCase() === expectedPath.toLowerCase()) {
    return { ok: true, path: expectedPath };
  }
  // 兼容 8.3 短名 / symlink / Junction 祖先路径：比对末尾结构匹配且 realpath 落在同一归档文件
  const parsed = path.win32.parse(normRaw);
  const segs = normRaw.slice(parsed.root.length).split('\\').filter(Boolean);
  const tailMatches =
    segs.length >= expectedRelParts.length &&
    expectedRelParts.every(
      (part, idx) => segs[segs.length - expectedRelParts.length + idx].toLowerCase() === part.toLowerCase(),
    );
  if (!tailMatches) {
    return { ok: false, reason: 'outside' };
  }
  try {
    const rawRealTarget = realpathSafe(normRaw, { fsImpl });
    if (isNetworkPath(rawRealTarget)) return { ok: false, reason: 'outside' };
    const realTarget = normalizeArchiveTargetPath(rawRealTarget);
    if (realTarget.ok && realTarget.normalized.toLowerCase() === expectedPath.toLowerCase()) {
      return { ok: true, path: expectedPath };
    }
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      // 目标文件尚不存在时，校验其对应归档目录祖先经 realpathSafe 是否精确落在 realArchiveDir 内
      let ancestor = normRaw;
      for (let i = 0; i < expectedRelParts.length; i += 1) {
        ancestor = path.win32.dirname(ancestor);
      }
      try {
        const rawRealAncestor = realpathSafe(ancestor, { fsImpl });
        if (!isNetworkPath(rawRealAncestor)) {
          const realAncestor = normalizeArchiveTargetPath(rawRealAncestor);
          if (realAncestor.ok && realAncestor.normalized.toLowerCase() === normArchiveDir.toLowerCase()) {
            return { ok: true, path: expectedPath };
          }
        }
      } catch {
        // 归档祖先同样不存在或不可解析，按 outside 处理
      }
    }
    return { ok: false, reason: 'outside' };
  }
  return { ok: false, reason: 'outside' };
}

/**
 * 核验并返回 runsDir/<runId>/files.json 授权真实路径（统一经 realpathSafe 兼容 Windows 8.3 短路径）。
 */
export function resolveAuthorizedFrozenJsonPath(runsDir, runId, rawFilesPath, { fsImpl = fs } = {}) {
  if (typeof runsDir !== 'string' || !runsDir.trim() || !isSafeRunIdSegment(runId)) return null;
  if (typeof rawFilesPath !== 'string' || !rawFilesPath.trim()) return null;
  try {
    const baseDir = path.resolve(runsDir, runId);
    const expectedPath = path.resolve(baseDir, 'files.json');
    const rawResolved = path.resolve(rawFilesPath);
    const realBase = realpathSafe(baseDir, { fsImpl });
    const realExpected = realpathSafe(expectedPath, { fsImpl });
    const realTarget = realpathSafe(rawResolved, { fsImpl });
    const normBase = normalizeWinPath(realBase).toLowerCase();
    const normExpected = normalizeWinPath(realExpected).toLowerCase();
    const normTarget = normalizeWinPath(realTarget).toLowerCase();
    const prefix = normBase.endsWith('\\') ? normBase : `${normBase}\\`;
    if (!normTarget.startsWith(prefix) || normTarget !== normExpected) return null;
    return realTarget;
  } catch {
    return null;
  }
}

/**
 * 有界读取并解析授权冻结清单 files.json。
 */
export function readAuthorizedFrozenManifest(
  runsDir,
  runId,
  filesPath,
  { maxBytes = MAX_FROZEN_MANIFEST_BYTES, fsImpl = fs } = {},
) {
  if (typeof runsDir !== 'string' || !runsDir.trim() || !isSafeRunIdSegment(runId)) {
    return { ok: false, reason: 'invalid_archive' };
  }
  const realFilesPath = resolveAuthorizedFrozenJsonPath(runsDir, runId, filesPath, { fsImpl });
  if (!realFilesPath) return { ok: false, reason: 'files_missing' };
  const raw = readBoundedFileSync({ targetPath: realFilesPath, maxBytes, fsImpl });
  if (!raw.ok || raw.truncated) {
    return { ok: false, reason: 'files_invalid' };
  }
  try {
    const parsed = JSON.parse(raw.buffer.toString('utf8'));
    if (!isPlainObject(parsed)) return { ok: false, reason: 'files_invalid' };
    const changed = sortedUniqueStrings(parsed.changed);
    const added = sortedUniqueStrings(parsed.added);
    const deleted = sortedUniqueStrings(parsed.deleted);
    const addedMap = new Map();
    if (Array.isArray(parsed.addedFiles)) {
      for (const af of parsed.addedFiles) {
        if (!isPlainObject(af) || typeof af.path !== 'string' || !af.path || typeof af.frozenPath !== 'string') {
          continue;
        }
        addedMap.set(af.path, {
          path: af.path,
          frozenPath: af.frozenPath,
          truncated: af.truncated === true,
          bytes: Number.isSafeInteger(af.bytes) ? af.bytes : null,
        });
      }
    }
    return {
      ok: true,
      realFilesPath,
      changed,
      added,
      deleted,
      addedMap,
      diffTruncated: parsed.diffTruncated === true,
      hasAddedTruncated: [...addedMap.values()].some((f) => f.truncated),
    };
  } catch {
    return { ok: false, reason: 'files_read_failed' };
  }
}

/**
 * 核验并返回 runsDir/<runId>/added/<relPath> 授权真实路径（统一经 realpathSafe 兼容 Windows 8.3 短路径）。
 */
export function resolveAuthorizedAddedFilePath(
  runsDir,
  runId,
  relPath,
  rawFrozenPath,
  { maxBytes = MAX_FROZEN_ADDED_FILE_BYTES, fsImpl = fs } = {},
) {
  if (typeof runsDir !== 'string' || !runsDir.trim() || !isSafeRunIdSegment(runId)) return null;
  if (typeof rawFrozenPath !== 'string' || !rawFrozenPath.trim()) return null;
  try {
    const candidate = path.resolve(runsDir, runId, 'added', ...relPath.split('/'));
    const realBase = realpathSafe(path.resolve(runsDir, runId), { fsImpl });
    const realTarget = realpathSafe(candidate, { fsImpl });
    const normBase = normalizeWinPath(realBase).toLowerCase();
    const normTarget = normalizeWinPath(realTarget).toLowerCase();
    const prefix = normBase.endsWith('\\') ? normBase : `${normBase}\\`;
    if (!normTarget.startsWith(prefix)) return null;
    const st = fsImpl.statSync(realTarget);
    if (!st.isFile() || st.size > maxBytes) return null;
    return realTarget;
  } catch {
    return null;
  }
}

/**
 * 逐字节比较前后两次冻结交付产物（diff.patch 与 addedFiles），无法证实等价性时如实返回 comparable: false。
 */
export function compareFrozenMaterials({
  runsDir,
  curRunId,
  curManifest,
  curRealDiffPath,
  prevRunId,
  prevFilesPath,
  prevDiffPath,
  fsImpl = fs,
}) {
  const prevManifestRes = readAuthorizedFrozenManifest(runsDir, prevRunId, prevFilesPath, { fsImpl });
  if (!prevManifestRes.ok) return { comparable: false, reason: prevManifestRes.reason };
  const prevRealDiffPath = resolveAuthorizedArtifactPathForDir(runsDir, prevRunId, prevDiffPath, 'diff');
  if (!prevRealDiffPath) return { comparable: false, reason: 'prev_diff_missing' };

  if (
    !sameStringArray(curManifest.changed, prevManifestRes.changed) ||
    !sameStringArray(curManifest.added, prevManifestRes.added) ||
    !sameStringArray(curManifest.deleted, prevManifestRes.deleted)
  ) {
    return { comparable: true, equal: false };
  }
  if (curManifest.diffTruncated || prevManifestRes.diffTruncated) {
    return { comparable: false, reason: 'diff_truncated' };
  }
  const diffCmp = areFilesByteEqual(curRealDiffPath, prevRealDiffPath, { fsImpl });
  if (!diffCmp.comparable || !diffCmp.equal) return diffCmp;

  for (const relPath of curManifest.added) {
    const curAf = curManifest.addedMap.get(relPath);
    const prevAf = prevManifestRes.addedMap.get(relPath);
    if (!curAf || !prevAf) return { comparable: false, reason: 'added_metadata_missing' };
    if (curAf.truncated || prevAf.truncated) return { comparable: false, reason: 'added_truncated' };
    if (curAf.bytes !== null && prevAf.bytes !== null && curAf.bytes !== prevAf.bytes) {
      return { comparable: true, equal: false };
    }
    const curAddedPath = resolveAuthorizedAddedFilePath(runsDir, curRunId, relPath, curAf.frozenPath, { fsImpl });
    const prevAddedPath = resolveAuthorizedAddedFilePath(runsDir, prevRunId, relPath, prevAf.frozenPath, { fsImpl });
    if (!curAddedPath || !prevAddedPath) return { comparable: false, reason: 'added_missing' };
    const fileCmp = areFilesByteEqual(curAddedPath, prevAddedPath, { fsImpl });
    if (!fileCmp.comparable || !fileCmp.equal) return fileCmp;
  }
  return { comparable: true, equal: true };
}

/**
 * 解析报告/差异产物所在目录（兼容 Windows 盘符与 POSIX 路径）。
 */
export function resolveArtifactDirSafe(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const trimmed = filePath.trim();
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || /^[/\\]{2}\?[/\\]/.test(trimmed)) {
    return normalizeWinPath(path.win32.dirname(trimmed));
  }
  return path.dirname(trimmed);
}
