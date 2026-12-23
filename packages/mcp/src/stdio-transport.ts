// packages/mcp/src/stdio-transport.ts — 基于 stdio 的双向 MCP JSON-RPC 传输（NDJSON / Content-Length 双协议）

import type { Readable, Writable } from 'node:stream';
import type { RootsRequestSender } from './roots.ts';

export interface StdioTransportServerLike {
  handleMessage(message: unknown): Promise<unknown>;
  setClientRequestSender(sender: RootsRequestSender | undefined): void;
}

export interface StdioTransportHandle {
  close(): void;
}

/** 启动基于 stdio 的双向 MCP JSON-RPC 服务（同时兼容 NDJSON 行协议与 Content-Length 帧头，支持服务端发起 roots/list 请求）。 */
export function attachStdioTransport(
  server: StdioTransportServerLike,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): StdioTransportHandle {
  let buffer = Buffer.alloc(0);
  let closed = false;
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

  const writeMessage = (payloadObj: unknown, framed: boolean): void => {
    if (closed) return;
    const payload = JSON.stringify(payloadObj);
    if (framed) {
      const byteLength = Buffer.byteLength(payload, 'utf8');
      output.write(`Content-Length: ${byteLength}\r\n\r\n${payload}`);
    } else {
      output.write(`${payload}\n`);
    }
  };

  server.setClientRequestSender((method, params, timeoutMs) => {
    if (closed) {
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

    void server.handleMessage(parsed).then((response) => {
      if (response) {
        writeMessage(response, framed);
      }
    });
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
      }
      if (buffer.length === 0) return;

      const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^content-length:/i.test(preview)) {
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const contentLength = Number(match[1]);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + contentLength) return;
        const body = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        dispatchPayload(body, true);
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) return;
      const line = buffer.subarray(0, newlineIdx).toString('utf8').trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        dispatchPayload(line, false);
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    buffer = Buffer.concat([buffer, buf]);
    drainBuffer();
  };

  input.on('data', onData);
  input.resume();

  return {
    close() {
      if (closed) return;
      closed = true;
      input.off('data', onData);
      server.setClientRequestSender(undefined);
      for (const [, waiter] of pendingOutbound) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('stdio transport closed'));
      }
      pendingOutbound.clear();
    },
  };
}
