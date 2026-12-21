// Store 共享纯工具与产物归属校验模块（路径安全与 UTF-8 裁剪统一复用 src/platform/fs-security.mjs）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  resolveAuthorizedArtifactPathForDir,
  trimIncompleteUtf8Head,
  trimIncompleteUtf8Tail,
} from '../platform/fs-security.mjs';

export { resolveAuthorizedArtifactPathForDir };

/**
 * 严格解析自有 STRICT + CHECK(json_valid(...)) SQLite JSON 列：null/undefined 原样返回 null，损坏文本显式抛错。
 */
export function parseStoredJson(raw, label = 'json') {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `数据库 JSON 字段 ${label} 类型异常。`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `数据库 JSON 字段 ${label} 解析失败：${err?.message || 'invalid JSON'}`);
  }
}

export function isUniqueConstraintError(err) {
  const msg = String(err?.message || '');
  return err?.errcode === 2067 || /UNIQUE constraint failed/i.test(msg);
}

/**
 * 校验调用方传入的 instanceId 与当前激活实例代次一致（防轮换串台）。
 */
export function assertActiveInstanceId(ctx, instanceId) {
  const activeId = ctx.getActiveInstanceId();
  if (activeId && instanceId !== null && instanceId !== activeId) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `实例代次不匹配（active=${activeId}，actual=${instanceId}）。`,
    );
  }
}

export function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(raw) {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      Number.isSafeInteger(parsed.updatedAt) &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0 &&
      typeof parsed.filterHash === 'string'
    ) {
      return parsed;
    }
  } catch {}
  throw new ContractError(ERROR_CODES.INVALID_INPUT, '分页游标格式非法或已损坏。');
}

export function computeFilterHash(payload) {
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
}

/**
 * 安全读取 UTF-8 文件字节切片，避免在多字节字符中间切断产生乱码。
 * 非边界 offset 先向后对齐到完整字符，再按对齐起点读至多 limit 字节，尾端保留完整码点。
 */
export function readUtf8Slice(filePath, offset, limit) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const totalBytes = stat.size;
    if (offset >= totalBytes) {
      return { offset, nextOffset: null, totalBytes, hasMore: false, content: '' };
    }

    // 1) 非零 offset 落在多字节 UTF-8 续字节中间时，先向后对齐至下一个合法字符起始字节
    let alignedOffset = offset;
    if (offset > 0) {
      const probeLen = Math.min(3, totalBytes - offset);
      const probe = Buffer.allocUnsafe(probeLen);
      let probeRead = 0;
      while (probeRead < probeLen) {
        const n = fs.readSync(fd, probe, probeRead, probeLen - probeRead, offset + probeRead);
        if (n <= 0) break;
        probeRead += n;
      }
      alignedOffset = offset + trimIncompleteUtf8Head(probe.subarray(0, probeRead));
      if (alignedOffset >= totalBytes) {
        return { offset: alignedOffset, nextOffset: null, totalBytes, hasMore: false, content: '' };
      }
    }

    // 2) 从对齐后的起点读取至多 limit 字节，循环防短读
    const toRead = Math.min(limit, totalBytes - alignedOffset);
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    while (bytesRead < toRead) {
      const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, alignedOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }

    // 3) 若尚未到达文件末尾，检查末尾 1..3 字节是否为被截断的 UTF-8 多字节前导序列
    let validLen = trimIncompleteUtf8Tail(buf, bytesRead, totalBytes - alignedOffset);
    if (validLen === 0 && bytesRead > 0) {
      validLen = bytesRead;
    }

    const nextPos = alignedOffset + validLen;
    const hasMore = nextPos < totalBytes;
    return {
      offset: alignedOffset,
      nextOffset: hasMore ? nextPos : null,
      totalBytes,
      hasMore,
      content: buf.subarray(0, validLen).toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function getFileBytesSafe(filePath) {
  if (!filePath || typeof filePath !== 'string') return 0;
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/**
 * 安全读取字符串 UTF-8 字节切片，避免在多字节字符边界截断产生乱码。
 */
export function readStringUtf8Slice(str, offset = 0, limit = 4096) {
  const buf = Buffer.from(String(str ?? ''), 'utf8');
  const totalBytes = buf.length;
  if (offset >= totalBytes) {
    return { offset, nextOffset: null, totalBytes, hasMore: false, content: '' };
  }
  const alignedOffset = offset > 0
    ? offset + trimIncompleteUtf8Head(buf.subarray(offset, Math.min(totalBytes, offset + 3)))
    : offset;
  if (alignedOffset >= totalBytes) {
    return { offset: alignedOffset, nextOffset: null, totalBytes, hasMore: false, content: '' };
  }
  const windowBuf = buf.subarray(alignedOffset, Math.min(totalBytes, alignedOffset + limit));
  const validLen = trimIncompleteUtf8Tail(windowBuf, windowBuf.length, totalBytes - alignedOffset);
  const validEnd = alignedOffset + validLen;
  const hasMore = validEnd < totalBytes;
  return {
    offset: alignedOffset,
    nextOffset: hasMore ? validEnd : null,
    totalBytes,
    hasMore,
    content: buf.subarray(alignedOffset, validEnd).toString('utf8'),
  };
}
