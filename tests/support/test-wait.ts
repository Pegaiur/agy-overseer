// tests/support/test-wait.ts — 测试等待、超时分类与 UTF-8 流式行切分原语（零 node:child_process 依赖）

import { StringDecoder } from 'node:string_decoder';

/** 测试超时三分类：业务状态等待 / 外层 RPC 等待 / 进程与目录清理等待。 */
export type TestTimeoutKind = 'business' | 'rpc' | 'cleanup';

export interface TestTimeoutErrorOptions {
  readonly cause?: unknown;
  readonly message?: string;
}

/** 带显式分类（business / rpc / cleanup）、预算与标签的诚实超时错误。 */
export class TestTimeoutError extends Error {
  readonly kind: TestTimeoutKind;
  readonly timeoutMs: number;
  readonly label: string;

  constructor(
    kind: TestTimeoutKind,
    timeoutMs: number,
    label: string,
    options: TestTimeoutErrorOptions = {},
  ) {
    const message = options.message ?? `[timeout:${kind}] 等待超时（${timeoutMs}ms）：${label}`;
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'TestTimeoutError';
    this.kind = kind;
    this.timeoutMs = timeoutMs;
    this.label = label;
  }
}

export interface WaitUntilOptions {
  readonly timeoutMs: number;
  readonly intervalMs?: number;
  readonly label?: string;
  readonly kind?: TestTimeoutKind;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateWaitBudget(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`waitUntil timeoutMs 必须为非负有限数，实得：${String(timeoutMs)}`);
  }
  return timeoutMs;
}

/** 在剩余期限内执行同步或异步 predicate，防永不结算挂起与超期返回造成的假绿。 */
async function invokePredicateWithDeadline<T>(
  predicate: () => T | null | undefined | Promise<T | null | undefined>,
  deadline: number,
  kind: TestTimeoutKind,
  timeoutMs: number,
  label: string,
): Promise<T | null | undefined> {
  const remaining = deadline - Date.now();
  if (remaining < 0) {
    throw new TestTimeoutError(kind, timeoutMs, label);
  }
  const raw = predicate();
  const isPromiseLike =
    raw !== null &&
    (typeof raw === 'object' || typeof raw === 'function') &&
    typeof (raw as PromiseLike<unknown>).then === 'function';
  if (!isPromiseLike) {
    if (Date.now() > deadline) {
      throw new TestTimeoutError(kind, timeoutMs, label);
    }
    return raw;
  }

  const promise = Promise.resolve(raw);
  // 防止超期放弃后滞后 rejection 触发 UnhandledPromiseRejection
  promise.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new TestTimeoutError(kind, timeoutMs, label));
        }, Math.max(0, remaining));
      }),
    ]);
    if (Date.now() > deadline) {
      throw new TestTimeoutError(kind, timeoutMs, label);
    }
    return value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 轮询同步或异步 predicate，直到返回首个非 nullish 值（保留 0 / '' / false 等合法假值）。
 * 每次异步调用均受剩余 deadline 硬约束；超时必抛 TestTimeoutError，绝不挂起或超期假绿。
 */
export async function waitUntilValue<T>(
  predicate: () => T | null | undefined | Promise<T | null | undefined>,
  options: WaitUntilOptions,
): Promise<NonNullable<T>> {
  const timeoutMs = validateWaitBudget(options.timeoutMs);
  const intervalMs = Math.max(1, options.intervalMs ?? 25);
  const kind = options.kind ?? 'business';
  const label = options.label ?? 'condition';
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await invokePredicateWithDeadline(predicate, deadline, kind, timeoutMs, label);
    if (value !== null && value !== undefined) {
      return value as NonNullable<T>;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new TestTimeoutError(kind, timeoutMs, label);
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

/**
 * 轮询同步或异步条件函数直到返回 true；超时必抛 TestTimeoutError（默认 kind='business'）。
 */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  options: WaitUntilOptions,
): Promise<void> {
  await waitUntilValue(() => {
    const result = predicate();
    if (typeof result === 'boolean') return result ? true : undefined;
    return result.then((ok) => (ok ? true : undefined));
  }, options);
}

export interface Utf8LineSplitter {
  push(chunk: Buffer | Uint8Array): void;
  end(): void;
}

/**
 * 基于 node:string_decoder StringDecoder('utf8') 的跨块安全行切分器：
 * - 正确跨 chunk 拼接 2/3/4 字节 UTF-8 字符（中文与 Emoji 零 \uFFFD 损坏）；
 * - 规范剥离 CRLF 行尾的 \r；
 * - end() 幂等调用 decoder.end() 刷新尾帧（兼容无尾部换行输出）。
 */
export function createUtf8LineSplitter(onLine: (line: string) => void): Utf8LineSplitter {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let ended = false;

  const drainLines = (): void => {
    let idx = partial.indexOf('\n');
    while (idx !== -1) {
      const raw = partial.slice(0, idx);
      partial = partial.slice(idx + 1);
      onLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
      idx = partial.indexOf('\n');
    }
  };

  return {
    push(chunk) {
      if (ended) return;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      partial += decoder.write(buf);
      drainLines();
    },
    end() {
      if (ended) return;
      ended = true;
      partial += decoder.end();
      drainLines();
      if (partial.length > 0) {
        const tail = partial.endsWith('\r') ? partial.slice(0, -1) : partial;
        partial = '';
        onLine(tail);
      }
    },
  };
}
