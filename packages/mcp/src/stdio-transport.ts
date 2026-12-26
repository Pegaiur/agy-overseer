// packages/mcp/src/stdio-transport.ts — 基于 stdio 的双向 MCP JSON-RPC 传输（NDJSON / Content-Length 双协议、4 MiB 单帧护栏与输入/输出分离关闭）

import type { Readable, Writable } from 'node:stream';
import type { RootsRequestSender } from './roots.ts';

/** 单帧 JSON-RPC 消息体硬上限（4 MiB）。 */
export const MAX_STDIO_FRAME_BYTES = 4 * 1024 * 1024;
/** Content-Length 帧头硬上限（8 KiB），超限未见 \r\n\r\n 直接关闭防流失步。 */
export const MAX_STDIO_HEADER_BYTES = 8 * 1024;

export interface StdioTransportOptions {
  readonly maxFrameBytes?: number;
  readonly maxHeaderBytes?: number;
}

export interface StdioTransportServerLike {
  handleMessage(message: unknown): Promise<unknown>;
  setClientRequestSender(sender: RootsRequestSender | undefined): void;
}

export interface StdioTransportHandle {
  close(): void;
}

const CONTENT_LENGTH_PREFIX = 'content-length:';

function extractValidRequestId(
  parsed: unknown,
): { readonly hasId: true; readonly id: string | number | null } | { readonly hasId: false } {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { hasId: false };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, 'id')) {
    return { hasId: false };
  }
  const rawId = (parsed as { id?: unknown }).id;
  if (
    rawId === null ||
    typeof rawId === 'string' ||
    (typeof rawId === 'number' && Number.isFinite(rawId))
  ) {
    return { hasId: true, id: rawId };
  }
  return { hasId: false };
}

/**
 * 启动基于 stdio 的双向 MCP JSON-RPC 服务：
 * - 兼容 NDJSON 行协议与 Content-Length 帧头，支持服务端发起 roots/list 请求；
 * - 区分 inputEnded（停止读新帧、清理 roots/list 等待者、允许已受理请求完成回包）与 outputClosed/close()；
 * - 强制单帧 4 MiB / 帧头 8 KiB 护栏，并对 handleMessage 异常兜底（有合法 id 回 -32603，通知静默收口）。
 */
export function attachStdioTransport(
  server: StdioTransportServerLike,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  options: StdioTransportOptions = {},
): StdioTransportHandle {
  const maxFrameBytes = options.maxFrameBytes ?? MAX_STDIO_FRAME_BYTES;
  const maxHeaderBytes = options.maxHeaderBytes ?? MAX_STDIO_HEADER_BYTES;

  let buffer: Buffer = Buffer.alloc(0);
  let inputEnded = false;
  let outputClosed = false;
  let closed = false;
  let discardingOversizedLine = false;
  let skippingOversizedBodyBytes = 0;
  let lastFramedMode = false;
  let outboundSeq = 0;
  const pendingOutbound = new Map<
    string,
    {
      readonly resolve: (result: unknown) => void;
      readonly reject: (err: Error) => void;
      readonly timer: NodeJS.Timeout;
    }
  >();

  const rejectPendingOutbound = (reason: string): void => {
    for (const [, waiter] of pendingOutbound) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    pendingOutbound.clear();
  };

  const stopInputReading = (reason: string): void => {
    if (inputEnded) return;
    inputEnded = true;
    input.off('data', onData);
    input.off('end', onInputEnd);
    input.off('close', onInputClose);
    input.off('error', onInputError);
    buffer = Buffer.alloc(0);
    server.setClientRequestSender(undefined);
    rejectPendingOutbound(reason);
  };

  let outputListenersAttached = true;

  const detachOutputListeners = (): void => {
    if (!outputListenersAttached) return;
    outputListenersAttached = false;
    output.off('error', onOutputError);
    output.off('close', onOutputClose);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    outputClosed = true;
    stopInputReading('stdio transport closed');
    if (output.destroyed || (output as { closed?: boolean }).closed === true) {
      detachOutputListeners();
    }
  };

  const writeMessage = (payloadObj: unknown, framed: boolean): void => {
    if (closed || outputClosed || output.writableEnded || output.destroyed) return;
    const payload = JSON.stringify(payloadObj);
    try {
      if (framed) {
        const byteLength = Buffer.byteLength(payload, 'utf8');
        output.write(`Content-Length: ${byteLength}\r\n\r\n${payload}`);
      } else {
        output.write(`${payload}\n`);
      }
    } catch {
      outputClosed = true;
      close();
    }
  };

  const sendFrameLimitError = (message: string, framed: boolean): void => {
    writeMessage(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message } },
      framed,
    );
  };

  server.setClientRequestSender((method, params, timeoutMs) => {
    if (closed || inputEnded || outputClosed) {
      return Promise.reject(new Error('stdio transport already closed'));
    }
    outboundSeq += 1;
    const reqId = `ovsr-srv-${outboundSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOutbound.delete(reqId);
        reject(new Error(`客户端响应 ${method} 超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      timer.unref?.();

      pendingOutbound.set(reqId, { resolve, reject, timer });
      writeMessage(
        {
          jsonrpc: '2.0',
          id: reqId,
          method,
          params,
        },
        lastFramedMode,
      );
    });
  });

  const dispatchPayload = (rawJson: string, framed: boolean): void => {
    lastFramedMode = framed;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      writeMessage(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        framed,
      );
      return;
    }

    // 处理客户端对服务端请求（如 roots/list）的响应
    if (parsed && typeof parsed === 'object' && !('method' in parsed) && 'id' in parsed) {
      const respObj = parsed as { id?: unknown; result?: unknown; error?: { message?: string } };
      const key = String(respObj.id);
      const waiter = pendingOutbound.get(key);
      if (waiter) {
        pendingOutbound.delete(key);
        clearTimeout(waiter.timer);
        if (respObj.error) {
          waiter.reject(new Error(respObj.error.message ?? 'client request failed'));
        } else {
          waiter.resolve(respObj.result);
        }
      }
      return;
    }

    const reqIdInfo = extractValidRequestId(parsed);
    void Promise.resolve()
      .then(() => server.handleMessage(parsed))
      .then(
        (response) => {
          if (response) {
            writeMessage(response, framed);
          }
        },
        (err: unknown) => {
          if (reqIdInfo.hasId) {
            writeMessage(
              {
                jsonrpc: '2.0',
                id: reqIdInfo.id,
                error: {
                  code: -32603,
                  message: err instanceof Error ? err.message : String(err),
                },
              },
              framed,
            );
          }
        },
      );
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0 && !closed && !inputEnded) {
      // 1. 跳过超限 Content-Length 帧体精确字节，保持后续帧同步
      if (skippingOversizedBodyBytes > 0) {
        if (buffer.length < skippingOversizedBodyBytes) {
          skippingOversizedBodyBytes -= buffer.length;
          buffer = Buffer.alloc(0);
          return;
        }
        buffer = buffer.subarray(skippingOversizedBodyBytes);
        skippingOversizedBodyBytes = 0;
        continue;
      }

      // 2. 丢弃超限 NDJSON 残余字节直至下个换行，仅回单条错误
      if (discardingOversizedLine) {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          buffer = Buffer.alloc(0);
          return;
        }
        buffer = buffer.subarray(nlIdx + 1);
        discardingOversizedLine = false;
        continue;
      }

      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
      }
      if (buffer.length === 0) return;

      const previewLen = Math.min(buffer.length, 32);
      const preview = buffer.subarray(0, previewLen).toString('ascii');
      const hasEarlyNewline = buffer.subarray(0, Math.min(buffer.length, CONTENT_LENGTH_PREFIX.length)).includes(0x0a);
      const isCompleteContentLengthPrefix = /^content-length:/i.test(preview);
      const isPartialContentLengthPrefix =
        !isCompleteContentLengthPrefix &&
        !hasEarlyNewline &&
        buffer.length < CONTENT_LENGTH_PREFIX.length &&
        CONTENT_LENGTH_PREFIX.startsWith(preview.toLowerCase());

      if (isPartialContentLengthPrefix) {
        return;
      }

      if (isCompleteContentLengthPrefix) {
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) {
          const len = buffer.length;
          const sepPrefixLen =
            len >= 3 && buffer[len - 3] === 0x0d && buffer[len - 2] === 0x0a && buffer[len - 1] === 0x0d
              ? 3
              : len >= 2 && buffer[len - 2] === 0x0d && buffer[len - 1] === 0x0a
                ? 2
                : len >= 1 && buffer[len - 1] === 0x0d
                  ? 1
                  : 0;
          if (len - sepPrefixLen > maxHeaderBytes) {
            sendFrameLimitError(`Content-Length 帧头超过上限（${maxHeaderBytes} 字节）。`, true);
            close();
          }
          return;
        }
        if (sepIdx > maxHeaderBytes) {
          sendFrameLimitError(`Content-Length 帧头超过上限（${maxHeaderBytes} 字节）。`, true);
          close();
          return;
        }
        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const match = /(?:^|\r\n)content-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(headerText);
        if (!match) {
          sendFrameLimitError('非法的 Content-Length 帧头。', true);
          close();
          return;
        }
        const contentLength = Number(match[1]);
        if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
          sendFrameLimitError('非法的 Content-Length 帧长度。', true);
          close();
          return;
        }
        const bodyStart = sepIdx + 4;
        if (contentLength > maxFrameBytes) {
          lastFramedMode = true;
          sendFrameLimitError(`单帧消息体超过上限（${maxFrameBytes} 字节）。`, true);
          const available = buffer.length - bodyStart;
          if (available >= contentLength) {
            buffer = buffer.subarray(bodyStart + contentLength);
            continue;
          }
          skippingOversizedBodyBytes = contentLength - available;
          buffer = Buffer.alloc(0);
          return;
        }
        if (buffer.length < bodyStart + contentLength) return;
        const body = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        dispatchPayload(body, true);
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        const effectiveLen =
          buffer.length > 0 && buffer[buffer.length - 1] === 0x0d ? buffer.length - 1 : buffer.length;
        if (effectiveLen > maxFrameBytes) {
          lastFramedMode = false;
          discardingOversizedLine = true;
          buffer = Buffer.alloc(0);
          sendFrameLimitError(`单帧消息体超过上限（${maxFrameBytes} 字节）。`, false);
        }
        return;
      }
      const lineByteLen =
        newlineIdx > 0 && buffer[newlineIdx - 1] === 0x0d ? newlineIdx - 1 : newlineIdx;
      if (lineByteLen > maxFrameBytes) {
        lastFramedMode = false;
        buffer = buffer.subarray(newlineIdx + 1);
        sendFrameLimitError(`单帧消息体超过上限（${maxFrameBytes} 字节）。`, false);
        continue;
      }
      const line = buffer.subarray(0, newlineIdx).toString('utf8').trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        dispatchPayload(line, false);
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (closed || inputEnded) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;
    buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
    drainBuffer();
  };

  const onInputEnd = () => {
    stopInputReading('stdio input ended');
  };

  const onInputClose = () => {
    stopInputReading('stdio input closed');
  };

  const onInputError = () => {
    stopInputReading('stdio input error');
  };

  const onOutputClose = () => {
    outputClosed = true;
    close();
    detachOutputListeners();
  };

  const onOutputError = () => {
    outputClosed = true;
    close();
  };

  input.on('data', onData);
  input.on('end', onInputEnd);
  input.on('close', onInputClose);
  input.on('error', onInputError);
  output.on('close', onOutputClose);
  output.on('error', onOutputError);
  input.resume();

  return { close };
}
