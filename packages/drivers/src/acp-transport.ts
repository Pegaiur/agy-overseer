// packages/drivers/src/acp-transport.ts — 逐行 NDJSON JSON-RPC 2.0 传输层（支持背压、15s RPC 超时与 EOF 分离排空）

import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_ACP_RPC_TIMEOUT_MS = 15_000;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcRequestMessage {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotificationMessage {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

export interface StartRpcOptions {
  /** null 表示禁用超时（如 session/prompt 由截止计时器管理）；默认 15,000 ms。 */
  readonly timeoutMs?: number | null;
  /** prompt RPC 在 stdout EOF 时保留给退出排空与终态仲裁，不被立即拒绝。 */
  readonly isPrompt?: boolean;
  /** 匹配到该请求成功 JSON-RPC 响应时同步触发（早于 Promise 微任务及同块后续行解析）。 */
  readonly onResponse?: (result: unknown) => void;
}

export interface StartedRpcHandle<T = unknown> {
  readonly id: number;
  readonly writePromise: Promise<void>;
  readonly promise: Promise<T>;
}

export interface AcpTransportOptions {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly defaultTimeoutMs?: number;
  readonly onNotification?: (msg: JsonRpcNotificationMessage) => void;
  readonly onRequest?: (msg: JsonRpcRequestMessage) => Promise<void> | void;
  readonly onParseError?: (line: string, err: unknown) => void;
  readonly onStdinError?: (err: Error) => void;
  readonly onStdoutEnd?: () => void;
}

export class AcpRpcError extends Error {
  readonly code: number | string;
  readonly rpcData?: unknown;

  constructor(code: number | string, message: string, rpcData?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
    this.rpcData = rpcData;
  }
}

interface PendingRpcEntry {
  readonly id: number;
  readonly method: string;
  readonly isPrompt: boolean;
  readonly timer: ReturnType<typeof setTimeout> | null;
  readonly onResponse?: (result: unknown) => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

export class AcpTransport {
  readonly #stdin: Writable;
  readonly #stdout: Readable;
  readonly #defaultTimeoutMs: number;
  readonly #onNotification?: AcpTransportOptions['onNotification'];
  readonly #onRequest?: AcpTransportOptions['onRequest'];
  readonly #onParseError?: AcpTransportOptions['onParseError'];
  readonly #onStdinError?: AcpTransportOptions['onStdinError'];
  readonly #onStdoutEnd?: AcpTransportOptions['onStdoutEnd'];

  readonly #pending = new Map<number, PendingRpcEntry>();
  readonly #stdoutEndWaiters = new Set<() => void>();
  readonly #decoder = new StringDecoder('utf8');
  #nextId = 1;
  #lineBuffer = '';
  #stdoutEnded = false;
  #closed = false;

  readonly #handleData: (chunk: Buffer | string) => void;
  readonly #handleEnd: () => void;
  readonly #handleStdinErr: (err: Error) => void;

  constructor(options: AcpTransportOptions) {
    this.#stdin = options.stdin;
    this.#stdout = options.stdout;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_ACP_RPC_TIMEOUT_MS;
    this.#onNotification = options.onNotification;
    this.#onRequest = options.onRequest;
    this.#onParseError = options.onParseError;
    this.#onStdinError = options.onStdinError;
    this.#onStdoutEnd = options.onStdoutEnd;

    this.#handleData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
      if (text.length > 0) {
        this.#onStdoutData(text);
      }
    };
    this.#handleEnd = () => {
      this.#onStdoutEof();
    };
    this.#handleStdinErr = (err: Error) => {
      // 关闭后保持静默吸收，绝不令 stdin 裸露无 error 监听而击穿 Sidecar；仅未关闭时转发业务回调
      if (!this.#closed) {
        this.#onStdinError?.(err);
      }
    };

    this.#stdout.on('data', this.#handleData);
    this.#stdout.once('end', this.#handleEnd);
    this.#stdout.once('close', this.#handleEnd);
    this.#stdin.on('error', this.#handleStdinErr);
  }

  get stdoutEnded(): boolean {
    return this.#stdoutEnded;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #writeLine(payload: Record<string, unknown>): Promise<void> {
    if (this.#closed || this.#stdin.destroyed || this.#stdin.writableEnded || !this.#stdin.writable) {
      const err = new AcpRpcError('STDIN_UNWRITABLE', 'ACP stdin 不可写或已关闭。');
      return Promise.reject(err);
    }

    let encoded: string;
    try {
      encoded = `${JSON.stringify(payload)}\n`;
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        if (err) {
          this.#onStdinError?.(err);
          reject(err);
        } else {
          resolve();
        }
      };

      try {
        // stdin.write 返回 false 仅表示内核缓冲背压，绝非写失败；以写回调为准
        this.#stdin.write(encoded, 'utf8', (err) => {
          done(err ?? null);
        });
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * 发起 JSON-RPC 2.0 请求，严格分离 writePromise（stdin 写确认）与 promise（RPC 响应）：
   * - 递增数字 ID 从 1 起，按 ID 乱序匹配；
   * - 默认 15s 超时拒绝 ETIMEDOUT 并删除 pending（忽略迟到回包）；
   * - isPrompt=true 时允许在 stdout EOF 后留待退出排空与终态仲裁。
   */
  startRpc<T = unknown>(
    method: string,
    params?: unknown,
    options: StartRpcOptions = {},
  ): StartedRpcHandle<T> {
    const id = this.#nextId;
    this.#nextId += 1;
    const isPrompt = options.isPrompt === true;
    const timeoutMs =
      options.timeoutMs === undefined ? this.#defaultTimeoutMs : options.timeoutMs;

    let resolveResp!: (value: T) => void;
    let rejectResp!: (err: Error) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveResp = resolve;
      rejectResp = reject;
    });

    if (this.#closed || (this.#stdoutEnded && !isPrompt)) {
      const eofErr = new AcpRpcError('STDOUT_EOF', `ACP stdout 已结束，无法发起控制 RPC：${method}`);
      rejectResp(eofErr);
      return {
        id,
        writePromise: Promise.reject(eofErr),
        promise,
      };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (timeoutMs !== null && timeoutMs > 0) {
      timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        entry.reject(
          new AcpRpcError('ETIMEDOUT', `ACP RPC ${method}（id=${id}）超时（${timeoutMs}ms）。`),
        );
      }, Math.max(1, Math.floor(timeoutMs)));
    }

    const entry: PendingRpcEntry = {
      id,
      method,
      isPrompt,
      timer,
      onResponse: options.onResponse,
      resolve: (val) => resolveResp(val as T),
      reject: (err) => rejectResp(err),
    };
    this.#pending.set(id, entry);

    const message: Record<string, unknown> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const writePromise = this.#writeLine(message);
    writePromise.catch((err: unknown) => {
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    });

    return { id, writePromise, promise };
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options: StartRpcOptions = {},
  ): Promise<T> {
    const handle = this.startRpc<T>(method, params, options);
    // 防止仅等待 promise 时 writePromise 产生未捕获拒绝
    handle.writePromise.catch(() => {});
    return handle.promise;
  }

  sendNotification(method: string, params?: unknown): Promise<void> {
    const message: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return this.#writeLine(message);
  }

  sendResponse(id: number | string, result: unknown): Promise<void> {
    return this.#writeLine({
      jsonrpc: '2.0',
      id,
      result,
    });
  }

  sendError(
    id: number | string,
    code: number,
    message: string,
    data?: unknown,
  ): Promise<void> {
    return this.#writeLine({
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    });
  }

  endStdin(): void {
    try {
      if (!this.#stdin.destroyed && !this.#stdin.writableEnded) {
        this.#stdin.end();
      }
    } catch {
      // 忽略关闭异常
    }
  }

  /** 进程退出后有界排空 stdout（默认 100ms，契约区间 50–250ms）。 */
  waitStdoutDrained(timeoutMs = 100): Promise<boolean> {
    if (this.#stdoutEnded) return Promise.resolve(true);
    const bounded = Math.max(1, Math.min(250, Math.floor(timeoutMs)));
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ended: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#stdoutEndWaiters.delete(onEnd);
        resolve(ended);
      };
      const onEnd = () => finish(true);
      const timer = setTimeout(() => finish(this.#stdoutEnded), bounded);
      this.#stdoutEndWaiters.add(onEnd);
    });
  }

  /** 排空结束后显式拒绝残留的 prompt RPC。 */
  rejectPendingPrompts(err: Error): void {
    for (const [id, entry] of [...this.#pending.entries()]) {
      if (!entry.isPrompt) continue;
      this.#pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  close(reasonError?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    const err = reasonError ?? new AcpRpcError('TRANSPORT_CLOSED', 'ACP 传输层已关闭。');
    for (const [id, entry] of [...this.#pending.entries()]) {
      this.#pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.#stdout.off('data', this.#handleData);
    this.#stdout.off('end', this.#handleEnd);
    this.#stdout.off('close', this.#handleEnd);
    // 刻意保留 this.#handleStdinErr 在 stdin 上吸收滞后 EPIPE，严禁卸载唯一 error 监听
  }

  #onStdoutData(chunk: string): void {
    this.#lineBuffer += chunk;
    while (true) {
      const nlIdx = this.#lineBuffer.indexOf('\n');
      if (nlIdx === -1) break;
      const rawLine = this.#lineBuffer.slice(0, nlIdx).replace(/\r$/, '');
      this.#lineBuffer = this.#lineBuffer.slice(nlIdx + 1);
      this.#processLine(rawLine);
    }
  }

  #onStdoutEof(): void {
    if (this.#stdoutEnded) return;
    this.#stdoutEnded = true;
    const flushed = this.#decoder.end();
    if (flushed.length > 0) {
      this.#onStdoutData(flushed);
    }
    if (this.#lineBuffer.length > 0) {
      const tail = this.#lineBuffer.replace(/\r$/, '');
      this.#lineBuffer = '';
      this.#processLine(tail);
    }

    // stdout EOF 立即拒绝全部控制 RPC，但保留 prompt RPC 给退出排空与终态仲裁
    const eofErr = new AcpRpcError('STDOUT_EOF', 'ACP stdout 已到达 EOF。');
    for (const [id, entry] of [...this.#pending.entries()]) {
      if (entry.isPrompt) continue;
      this.#pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(eofErr);
    }

    for (const fn of [...this.#stdoutEndWaiters]) {
      fn();
    }
    this.#stdoutEndWaiters.clear();
    this.#onStdoutEnd?.();
  }

  #processLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      this.#onParseError?.(trimmed, err);
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    const obj = parsed as Record<string, unknown>;
    const hasId = obj['id'] !== undefined && obj['id'] !== null;
    const hasMethod = typeof obj['method'] === 'string' && obj['method'].length > 0;

    if (hasId && !hasMethod) {
      const numericId = typeof obj['id'] === 'number' ? obj['id'] : Number(obj['id']);
      if (!Number.isInteger(numericId)) return;
      const entry = this.#pending.get(numericId);
      if (!entry) return; // 超时或未知 ID 的迟到回包直接忽略
      this.#pending.delete(numericId);
      if (entry.timer) clearTimeout(entry.timer);

      if (obj['error'] && typeof obj['error'] === 'object') {
        const errObj = obj['error'] as Record<string, unknown>;
        const code = typeof errObj['code'] === 'number' ? errObj['code'] : -32000;
        const msg =
          typeof errObj['message'] === 'string' ? errObj['message'] : 'ACP JSON-RPC 错误';
        entry.reject(new AcpRpcError(code, msg, errObj['data']));
      } else {
        if (entry.onResponse) {
          try {
            entry.onResponse(obj['result']);
          } catch {
            // 同步响应钩子异常绝不中断后续 resolve 或同一 stdout chunk 的行处理循环
          }
        }
        entry.resolve(obj['result']);
      }
      return;
    }

    if (hasId && hasMethod) {
      const reqId = obj['id'];
      if (typeof reqId !== 'number' && typeof reqId !== 'string') return;
      const req: JsonRpcRequestMessage = {
        jsonrpc: '2.0',
        id: reqId,
        method: obj['method'] as string,
        ...(obj['params'] !== undefined ? { params: obj['params'] } : {}),
      };
      if (this.#onRequest) {
        void Promise.resolve(this.#onRequest(req)).catch(() => {});
      }
      return;
    }

    if (hasMethod) {
      const notif: JsonRpcNotificationMessage = {
        jsonrpc: '2.0',
        method: obj['method'] as string,
        ...(obj['params'] !== undefined ? { params: obj['params'] } : {}),
      };
      this.#onNotification?.(notif);
    }
  }
}
