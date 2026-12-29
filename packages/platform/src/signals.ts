// packages/platform/src/signals.ts — .done 原子信号文件读写与保留策略（默认隔离于 RuntimeLayout.signalsDir）

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  type DoneSignalPayload,
  type SignalsPort,
} from '@ovsr/protocol';

const SIGNAL_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
export const MAX_DONE_SIGNAL_BYTES = 512 as const;
const RETRY_DELAYS_MS = [20, 50, 120] as const;
const RETRYABLE_FS_CODES: ReadonlySet<string> = new Set([
  'EEXIST',
  'EPERM',
  'EACCES',
  'EBUSY',
  'EMFILE',
  'ENFILE',
]);

export const DEFAULT_SIGNAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SIGNAL_MAX_FILES = 1000;

export function assertValidSignalId(id: string): void {
  if (typeof id !== 'string' || !SIGNAL_ID_RE.test(id) || id.includes('..')) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `非法信号文件标识（仅允许 [a-zA-Z0-9._-]{1,128} 且不含 ..）：${String(id)}`,
      { reason: 'invalid_signal_id' },
    );
  }
}

function isValidDoneSignalPayload(raw: unknown): raw is DoneSignalPayload {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj['v'] === 1 &&
    typeof obj['runId'] === 'string' &&
    obj['runId'].length > 0 &&
    typeof obj['status'] === 'string' &&
    obj['status'].length > 0 &&
    typeof obj['endedAt'] === 'string' &&
    obj['endedAt'].length > 0
  );
}

/** 读取并校验 `<signalDir>/<id>.done`，不存在返回 null，超过 512 字节抛 TOO_LARGE。 */
export function readDoneSignal(signalDir: string, id: string): DoneSignalPayload | null {
  assertValidSignalId(id);
  const targetPath = path.join(signalDir, `${id}.done`);
  let fd: number;
  try {
    fd = fs.openSync(targetPath, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  try {
    const buf = Buffer.alloc(MAX_DONE_SIGNAL_BYTES + 1);
    const bytesRead = fs.readSync(fd, buf, 0, MAX_DONE_SIGNAL_BYTES + 1, 0);
    if (bytesRead > MAX_DONE_SIGNAL_BYTES) {
      throw new ContractError(
        ERROR_CODES.TOO_LARGE,
        `信号文件超过 ${MAX_DONE_SIGNAL_BYTES} 字节上限：${targetPath}`,
      );
    }
    const text = buf.subarray(0, bytesRead).toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isValidDoneSignalPayload(parsed)) return null;
    // 读边界兼容历史旧 .done 文件的 status='awaiting_human'，保持磁盘文件不变
    if (parsed.status === 'awaiting_human') {
      return {
        v: 1,
        runId: parsed.runId,
        status: 'standby',
        endedAt: parsed.endedAt,
      };
    }
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
}

export interface WriteDoneSignalOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly renameFn?: (oldPath: string, newPath: string) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 原子写入 `<signalDir>/<id>.done`：
 * - 同目录 `wx` 临时文件后原子 `rename`；
 * - 若目标已存在且为合法 `.done` 文件，视作已成功（幂等返回）；
 * - 遇可重试错误按 20/50/120ms 退避重试。
 */
export async function writeDoneSignal(
  signalDir: string,
  id: string,
  payload: DoneSignalPayload,
  options: WriteDoneSignalOptions = {},
): Promise<string> {
  assertValidSignalId(id);
  if (!isValidDoneSignalPayload(payload)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '非法的 .done 信号载荷。');
  }

  const normalized: DoneSignalPayload = {
    v: 1,
    runId: payload.runId,
    status: payload.status,
    endedAt: payload.endedAt,
  };
  const serialized = JSON.stringify(normalized);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_DONE_SIGNAL_BYTES) {
    throw new ContractError(
      ERROR_CODES.TOO_LARGE,
      `.done 信号载荷超过 ${MAX_DONE_SIGNAL_BYTES} 字节上限。`,
    );
  }

  fs.mkdirSync(signalDir, { recursive: true });
  const targetPath = path.join(signalDir, `${id}.done`);

  // 合法旧文件直接视作已成功
  try {
    if (readDoneSignal(signalDir, id) !== null) {
      return targetPath;
    }
  } catch {
    // 忽略预读异常，继续原子覆盖流程
  }

  const sleep = options.sleep ?? defaultSleep;
  const renameFn = options.renameFn ?? fs.renameSync;

  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    const tmpPath = path.join(
      signalDir,
      `.${id}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
    );
    let wroteTmp = false;
    try {
      fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', flag: 'wx' });
      wroteTmp = true;
      renameFn(tmpPath, targetPath);
      return targetPath;
    } catch (err) {
      lastError = err;
      if (wroteTmp) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // 忽略临时文件清理异常
        }
      }

      // 竞态下若合法目标文件已落盘，视作成功
      try {
        if (readDoneSignal(signalDir, id) !== null) {
          return targetPath;
        }
      } catch {
        // 忽略探测错误
      }

      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt < RETRY_DELAYS_MS.length && RETRYABLE_FS_CODES.has(code)) {
        await sleep(RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

export interface PruneDoneSignalsOptions {
  readonly maxAgeMs?: number;
  readonly maxFiles?: number;
  readonly nowMs?: number;
}

/** 按保留策略清理过期或超量 `.done` 文件（默认 7 天 / 最多 1000 文件）。 */
export function pruneDoneSignals(
  signalDir: string,
  options: PruneDoneSignalsOptions = {},
): number {
  if (!fs.existsSync(signalDir)) return 0;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_SIGNAL_MAX_AGE_MS;
  const maxFiles = options.maxFiles ?? DEFAULT_SIGNAL_MAX_FILES;
  const nowMs = options.nowMs ?? Date.now();

  const entries = fs
    .readdirSync(signalDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.done'));

  const survivors: Array<{ readonly filePath: string; readonly mtimeMs: number }> = [];
  let deleted = 0;

  for (const entry of entries) {
    const filePath = path.join(signalDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }

    if (nowMs - stat.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(filePath);
        deleted += 1;
      } catch {
        // 忽略并发已删
      }
    } else {
      survivors.push({ filePath, mtimeMs: stat.mtimeMs });
    }
  }

  if (survivors.length > maxFiles) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = survivors.length - maxFiles;
    for (let i = 0; i < excess; i += 1) {
      try {
        fs.unlinkSync(survivors[i]!.filePath);
        deleted += 1;
      } catch {
        // 忽略并发已删
      }
    }
  }

  return deleted;
}

/** 构造绑定到指定隔离目录的 SignalsPort 实例。 */
export function createSignalsStore(
  signalDir: string,
  pruneOptions?: Omit<PruneDoneSignalsOptions, 'nowMs'>,
): SignalsPort {
  return {
    writeDone(id: string, payload: DoneSignalPayload): Promise<string> {
      return writeDoneSignal(signalDir, id, payload);
    },
    readDone(id: string): DoneSignalPayload | null {
      return readDoneSignal(signalDir, id);
    },
    prune(): number {
      return pruneDoneSignals(signalDir, pruneOptions);
    },
  };
}
