// packages/sidecar/src/peer-inline-helpers.ts — 轮内 peer-ask 入参校验、UTF-8 截断、凭据比对与可中断驱动预检

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  type DriverProbeResult,
} from '@ovsr/protocol';

export const INLINE_PEER_DEFAULT_WAIT_MS = 90_000;
export const INLINE_PEER_MAX_REPLY_BYTES = 64 * 1024; // 64 KiB
export const INLINE_PEER_MAX_QUESTION_CHARS = 4_000;
export const INLINE_PEER_MAX_TO_CHARS = 64;
export const INLINE_PEER_MAX_REFS = 16;
export const INLINE_PEER_MAX_REF_CHARS = 512;

export interface ParsedInlinePeerAskInput {
  readonly parentRunId: string;
  readonly token: string;
  readonly to: string;
  readonly question: string;
  readonly refs?: readonly string[];
  readonly requestedTimeoutMs: number;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
} {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, totalBytes: buf.byteLength };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
    totalBytes: buf.byteLength,
  };
}

export function timingSafeTokenMatch(expectedBuf: Buffer, candidate: string): boolean {
  const candBuf = Buffer.from(candidate, 'utf8');
  if (candBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, candBuf);
}

/** 校验并归一化 POST /v1/peer-ask 入参。 */
export function parseInlinePeerAskInput(
  raw: Readonly<Record<string, unknown>>,
  defaultWaitMs: number,
): ParsedInlinePeerAskInput {
  const parentRunId = typeof raw['parentRunId'] === 'string' ? raw['parentRunId'].trim() : '';
  const token = typeof raw['token'] === 'string' ? raw['token'] : '';
  const to = typeof raw['to'] === 'string' ? raw['to'].trim() : '';
  const question = typeof raw['question'] === 'string' ? raw['question'] : '';

  if (!parentRunId || !token) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '缺少 parentRunId 或临时 token。', {
      reason: 'missing_peer_credentials',
    });
  }
  if (!to || to.length > INLINE_PEER_MAX_TO_CHARS) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.to 必须为 1–64 字符。', {
      reason: 'invalid_peer_target',
    });
  }
  if (question.trim().length < 1 || question.length > INLINE_PEER_MAX_QUESTION_CHARS) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.question 必须为 1–4000 字符。', {
      reason: 'invalid_peer_question',
    });
  }

  let refs: string[] | undefined;
  if (raw['refs'] !== undefined) {
    if (!Array.isArray(raw['refs']) || raw['refs'].length > INLINE_PEER_MAX_REFS) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.refs 最多 16 项。', {
        reason: 'invalid_peer_refs',
      });
    }
    refs = [];
    for (const item of raw['refs']) {
      if (typeof item !== 'string' || item.length === 0 || item.length > INLINE_PEER_MAX_REF_CHARS) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer.refs 每项须为 1–512 字符。', {
          reason: 'invalid_peer_refs',
        });
      }
      refs.push(item);
    }
  }

  const reqTimeoutRaw = raw['timeoutMs'];
  const requestedTimeoutMs =
    typeof reqTimeoutRaw === 'number' && Number.isFinite(reqTimeoutRaw) && reqTimeoutRaw > 0
      ? Math.min(reqTimeoutRaw, defaultWaitMs)
      : defaultWaitMs;

  return { parentRunId, token, to, question, refs, requestedTimeoutMs };
}

/** 可中断驱动预检：响应 askDeadlineAt、HTTP 断连信号、父撤销与停机排空，绝不泄漏定时器或监听。 */
export async function awaitInlinePeerProbeWithInterrupts(params: {
  readonly probePromise: Promise<DriverProbeResult>;
  readonly askDeadlineAt: number;
  readonly now: () => number;
  readonly isDisposed: () => boolean;
  readonly isGrantRevoked: () => boolean;
  readonly signal?: AbortSignal;
  readonly globalAborters: Set<(err: ContractError) => void>;
  readonly grantAborters: Set<(err: ContractError) => void>;
}): Promise<DriverProbeResult> {
  const { probePromise, askDeadlineAt, now, isDisposed, isGrantRevoked, signal, globalAborters, grantAborters } =
    params;
  if (isDisposed()) {
    void probePromise.catch(() => {});
    throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'Sidecar 正在排空关闭，拒绝轮内问询。', {
      reason: 'draining',
    });
  }
  if (signal?.aborted) {
    void probePromise.catch(() => {});
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '轮内问询客户端已断开连接。', {
      reason: 'peer_client_disconnected',
    });
  }
  if (isGrantRevoked()) {
    void probePromise.catch(() => {});
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行凭据已撤销。', {
      reason: 'PARENT_STOPPED',
    });
  }
  const remainingMs = askDeadlineAt - now();
  if (remainingMs <= 0) {
    void probePromise.catch(() => {});
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '轮内问询预检前已超过执行期限。', {
      reason: 'PEER_TIMEOUT',
    });
  }

  return await new Promise<DriverProbeResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onSignalAbort);
      globalAborters.delete(abortWithError);
      grantAborters.delete(abortWithError);
    };
    const finishResolve = (res: DriverProbeResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const abortWithError = (err: ContractError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onSignalAbort = () => {
      abortWithError(
        new ContractError(ERROR_CODES.STALE_CONTROL, '轮内问询预检期间客户端已断开连接。', {
          reason: 'peer_client_disconnected',
        }),
      );
    };
    const timer = setTimeout(() => {
      abortWithError(
        new ContractError(ERROR_CODES.INTERNAL_ERROR, '轮内问询驱动预检超时。', {
          reason: 'PEER_TIMEOUT',
        }),
      );
    }, Math.max(1, Math.floor(remainingMs)));
    timer.unref?.();

    signal?.addEventListener('abort', onSignalAbort, { once: true });
    globalAborters.add(abortWithError);
    grantAborters.add(abortWithError);

    probePromise.then(
      (res) => finishResolve(res),
      (err) =>
        abortWithError(
          err instanceof ContractError
            ? err
            : new ContractError(
                ERROR_CODES.DRIVER_UNAVAILABLE,
                `驱动预检失败：${err instanceof Error ? err.message : String(err)}`,
                { reason: 'driver_probe_failed' },
              ),
        ),
    );
  });
}
