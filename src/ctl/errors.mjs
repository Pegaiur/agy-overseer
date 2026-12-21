// src/ctl/errors.mjs — 本地运维控制层共享错误类型、安全脱敏与基础校验（零上层依赖，零副作用）。
import fs from 'node:fs';
import { ERROR_CODES } from '../shared/contract.mjs';
import { hasWorkerRoleEnv, isPlainObject } from '../shared/primitives.mjs';

export { isPlainObject };

export const PLUGIN_NAME = 'agy-overseer';
export const MAX_HTTP_RESPONSE_BYTES = 64 * 1024;
export const WIN_ABS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
export const SAFE_HEADER_VALUE_RE = /^[\x21-\x7e]{1,512}$/;
export const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]{1,64}$/;
export const SAFE_ERRNO_RE = /^[A-Z][A-Z0-9_]{1,31}$/;

export const ALLOWED_REMOTE_CODES = new Set([
  ...Object.values(ERROR_CODES),
  'UNAUTHORIZED',
  'INTERNAL_ERROR',
]);

export const CTL_EXIT_CODES = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  WORKER_CONTEXT: 3,
  BUILD_NOT_READY: 10,
  INSTALL_DENIED: 11,
  INSTALL_FAILED: 12,
  INSTALLED_INVALID: 13,
  SIDECAR_OFFLINE: 20,
  IPC_UNTRUSTED: 21,
  BUSY: 22,
  STALE_CONTROL: 23,
  ROTATION_TIMEOUT: 24,
  SIDECAR_VERSION: 25,
  SIDECAR_PROTOCOL: 26,
  SIDECAR_NOT_READY: 27,
});

export class CtlError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'CtlError';
    this.code = code;
    this.exitCode = CTL_EXIT_CODES[code] ?? CTL_EXIT_CODES.INTERNAL;
    if (meta.step !== undefined) this.step = meta.step;
    if (meta.httpStatus !== undefined) this.httpStatus = meta.httpStatus;
    if (meta.remoteCode !== undefined) this.remoteCode = meta.remoteCode;
    if (meta.errno !== undefined) this.errno = meta.errno;
    if (meta.version !== undefined) this.version = meta.version;
    if (meta.artifact !== undefined) this.artifact = meta.artifact;
    if (meta.reloadState !== undefined) this.reloadState = meta.reloadState;
    if (meta.observedRotation !== undefined) this.observedRotation = Boolean(meta.observedRotation);
    if (meta.detailCode !== undefined) this.detailCode = meta.detailCode;
    if (meta.corruptContent !== undefined) this.corruptContent = Boolean(meta.corruptContent);
  }
}

export function sanitizeVersion(value) {
  return typeof value === 'string' && SAFE_VERSION_RE.test(value) ? value : null;
}

export function sanitizeErrno(code) {
  return typeof code === 'string' && SAFE_ERRNO_RE.test(code) ? code : undefined;
}

export function isSafeHeaderValue(value, maxLen = 512) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen && SAFE_HEADER_VALUE_RE.test(value);
}

export function hasWorkerRoleMarker(env = process.env) {
  return hasWorkerRoleEnv(env);
}

export function parseJsonSafe(raw) {
  if (isPlainObject(raw)) {
    return { ok: true, value: raw };
  }
  if (typeof raw !== 'string') {
    return { ok: false, value: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, value: null };
  }
  try {
    const value = JSON.parse(trimmed);
    return { ok: true, value };
  } catch {
    return { ok: false, value: null };
  }
}

export function isReadableNonEmptyRegularFile(filePath, { fsImpl = fs, maxBytesExclusive = Infinity } = {}) {
  let lst;
  try {
    lst = fsImpl.lstatSync(filePath);
  } catch {
    return false;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size >= maxBytesExclusive) {
    return false;
  }
  let fd = null;
  try {
    fd = fsImpl.openSync(filePath, 'r');
    const st = fsImpl.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size >= maxBytesExclusive) {
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {}
    }
  }
}

export function extractSafeSidecarErrorEnvelope(parsed) {
  if (
    !isPlainObject(parsed) ||
    parsed.ok !== false ||
    !isPlainObject(parsed.error) ||
    typeof parsed.error.code !== 'string' ||
    typeof parsed.error.message !== 'string' ||
    typeof parsed.error.next !== 'string' ||
    !ALLOWED_REMOTE_CODES.has(parsed.error.code)
  ) {
    return { valid: false, remoteCode: null };
  }
  return { valid: true, remoteCode: parsed.error.code };
}

function cancelUnlockedBody(res) {
  try {
    const body = res?.body;
    if (body && typeof body.cancel === 'function' && body.locked === false) {
      Promise.resolve(body.cancel()).catch(() => {});
    }
  } catch {}
}

export function getHeaderInsensitive(headers, targetName) {
  if (!headers) return null;
  const lowerTarget = targetName.toLowerCase();
  if (typeof headers.get === 'function') {
    const val = headers.get(lowerTarget) ?? headers.get(targetName);
    return typeof val === 'string' && val.length > 0 ? val : null;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lowerTarget && typeof v === 'string' && v.length > 0) {
        return v;
      }
    }
  }
  return null;
}

/**
 * 含总预算、外部取消信号与字节上限的流式 HTTP 请求读取器（单一事实源：强制 redirect: 'manual'、3xx 取消响应体、单监听超时竞争与可选提取 Sidecar 响应头）。
 */
export async function fetchBoundedText(
  fetchImpl,
  url,
  init,
  { timeoutMs = 5_000, maxBytes = MAX_HTTP_RESPONSE_BYTES, includeHeaders = false, signal = null } = {},
) {
  if (signal?.aborted) {
    return { ok: false, kind: 'aborted', dispatched: false };
  }
  if (!Number.isFinite(timeoutMs) || Math.floor(timeoutMs) <= 0) {
    return { ok: false, kind: 'timeout', dispatched: false };
  }

  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  let settled = false;
  const boundedTimeout = Math.max(1, Math.floor(timeoutMs));
  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort(signal.reason);
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('http_timeout'));
  }, boundedTimeout);

  const abortKind = () => (externallyAborted ? 'aborted' : 'timeout');
  let onAbortRace = null;
  const abortPromise = new Promise((_, reject) => {
    if (controller.signal.aborted) {
      reject({ kind: abortKind() });
      return;
    }
    onAbortRace = () => reject({ kind: abortKind() });
    controller.signal.addEventListener('abort', onAbortRace, { once: true });
  });
  abortPromise.catch(() => {});

  const cleanupTimers = () => {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (onAbortRace) {
      controller.signal.removeEventListener('abort', onAbortRace);
      onAbortRace = null;
    }
  };

  let res = null;
  let bodyReadFinished = false;
  let dispatched = false;
  let headerMeta = null;
  let status = 0;

  try {
    dispatched = true;
    const fetchPromise = Promise.resolve(
      fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: controller.signal,
      }),
    );
    fetchPromise.then(
      (lateRes) => {
        if (settled) cancelUnlockedBody(lateRes);
      },
      () => {},
    );
    res = await Promise.race([fetchPromise, abortPromise]);

    status = Number.isSafeInteger(res?.status) ? res.status : 0;
    headerMeta = includeHeaders
      ? {
          hasHeaders: Boolean(res?.headers),
          headerInstanceId: getHeaderInsensitive(res?.headers, 'x-overseer-instance-id'),
          headerVersion: getHeaderInsensitive(res?.headers, 'x-overseer-version'),
        }
      : null;

    // 3xx 重定向直接取消体并保真返回状态码，绝不跟随
    if (status >= 300 && status < 400) {
      try {
        if (res?.body && typeof res.body.cancel === 'function' && res.body.locked !== true) {
          await res.body.cancel();
        }
      } catch {}
      bodyReadFinished = true;
      return { ok: true, status, text: '', dispatched, ...headerMeta };
    }

    const contentLengthHeader = getHeaderInsensitive(res?.headers, 'content-length');
    if (contentLengthHeader !== null) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > maxBytes) {
        try {
          if (res?.body && typeof res.body.cancel === 'function' && res.body.locked !== true) {
            await res.body.cancel();
          }
        } catch {}
        bodyReadFinished = true;
        return { ok: false, kind: 'oversized', status, dispatched, ...headerMeta };
      }
    }

    let text = '';
    if (res?.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      const onAbortReader = () => {
        try {
          Promise.resolve(reader.cancel()).catch(() => {});
        } catch {}
      };
      if (controller.signal.aborted) {
        onAbortReader();
        bodyReadFinished = true;
        return { ok: false, kind: abortKind(), status, dispatched, ...headerMeta };
      }
      controller.signal.addEventListener('abort', onAbortReader, { once: true });
      try {
        while (true) {
          const step = await Promise.race([reader.read(), abortPromise]);
          if (step.done) break;
          const rawChunk = step.value;
          const chunk =
            typeof rawChunk === 'string'
              ? Buffer.from(rawChunk, 'utf8')
              : rawChunk instanceof Uint8Array
                ? Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
                : Buffer.from(rawChunk || '');
          total += chunk.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {}
            bodyReadFinished = true;
            return { ok: false, kind: 'oversized', status, dispatched, ...headerMeta };
          }
          chunks.push(chunk);
        }
      } finally {
        controller.signal.removeEventListener('abort', onAbortReader);
      }
      bodyReadFinished = true;
      text = Buffer.concat(chunks, total).toString('utf8');
    } else if (typeof res?.text === 'function') {
      text = await Promise.race([res.text(), abortPromise]);
      bodyReadFinished = true;
      if (typeof text !== 'string') {
        text = '';
      }
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return { ok: false, kind: 'oversized', status, dispatched, ...headerMeta };
      }
    } else if (typeof res?.json === 'function') {
      const data = await Promise.race([res.json(), abortPromise]);
      bodyReadFinished = true;
      if (data === undefined) {
        return { ok: false, kind: 'parse', status, dispatched, ...headerMeta };
      }
      text = JSON.stringify(data);
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return { ok: false, kind: 'oversized', status, dispatched, ...headerMeta };
      }
    } else {
      bodyReadFinished = true;
    }

    if (externallyAborted) {
      return { ok: false, kind: 'aborted', status, dispatched, ...headerMeta };
    }
    if (timedOut) {
      return { ok: false, kind: 'timeout', status, dispatched, ...headerMeta };
    }
    return { ok: true, status, text, dispatched, ...headerMeta };
  } catch (err) {
    if (externallyAborted || err?.kind === 'aborted') {
      return { ok: false, kind: 'aborted', ...(res ? { status } : {}), dispatched, ...headerMeta };
    }
    if (timedOut || err?.kind === 'timeout' || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      return { ok: false, kind: 'timeout', ...(res ? { status } : {}), dispatched, ...headerMeta };
    }
    if (err instanceof SyntaxError) {
      return { ok: false, kind: 'parse', ...(res ? { status } : {}), dispatched, ...headerMeta };
    }
    return { ok: false, kind: 'network', ...(res ? { status } : {}), dispatched, ...headerMeta };
  } finally {
    settled = true;
    cleanupTimers();
    if (res && !bodyReadFinished) {
      cancelUnlockedBody(res);
    }
  }
}
