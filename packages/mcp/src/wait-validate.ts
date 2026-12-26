// packages/mcp/src/wait-validate.ts — overseer_wait 参数校验、计数汇总与信号目录监听辅助

import fs from 'node:fs';
import {
  PROTOCOL_SUGGESTED_ACTIONS,
  isExitClass,
  parseProtocolExitFact,
  parseWaitId,
  type CaseStatusSnapshotPort,
  type ExitClass,
  type ProtocolExitAnchor,
  type ProtocolSuggestedAction,
  type WaitCompactExit,
  type WaitCounts,
  type WaitItem,
  type WaitMode,
  type WaitTarget,
} from '@ovsr/protocol';
import {
  InvalidParamsError,
  assertClosedKeys,
  assertOptionalPositiveInt,
  assertPlainObject,
  assertRequiredString,
} from './validation.ts';

const WAIT_INPUT_KEYS = new Set(['targets', 'requestIds', 'mode', 'timeoutSec']);
const RUN_TARGET_KEYS = new Set(['kind', 'runId']);
const CASE_TARGET_KEYS = new Set(['kind', 'caseId', 'segment', 'waitId']);

export const MAX_RAW_INPUT_ITEMS = 64;
export const MAX_DEDUPED_TARGETS = 32;
export const DEFAULT_TIMEOUT_SEC = 300;
export const HARD_DEADLINE_MS = 640_000;
export const FINAL_VERIFY_GRACE_MS = 30_000;
export const DEFAULT_POLL_FALLBACK_MS = 15_000;

export interface ValidatedWaitInput {
  readonly targets: readonly WaitTarget[];
  readonly requestIds: readonly string[];
  readonly mode: WaitMode;
  readonly timeoutSec: number;
}

export function dedupeStrings(items: readonly string[] | undefined): readonly string[] | undefined {
  if (!items || items.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const s of items) {
    if (typeof s !== 'string' || s.length === 0 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out.length > 0 ? out : undefined;
}

export function validateWaitInput(raw: unknown): ValidatedWaitInput {
  const obj = assertPlainObject(raw, 'overseer_wait');
  assertClosedKeys(obj, WAIT_INPUT_KEYS, 'overseer_wait');

  let mode: WaitMode = 'any';
  if (obj['mode'] !== undefined) {
    if (obj['mode'] !== 'any' && obj['mode'] !== 'all') {
      throw new InvalidParamsError("overseer_wait 的 mode 仅支持 'any' 或 'all'。");
    }
    mode = obj['mode'];
  }

  const timeoutSec =
    assertOptionalPositiveInt(obj['timeoutSec'], 'timeoutSec', 1, 600) ?? DEFAULT_TIMEOUT_SEC;

  const targets: WaitTarget[] = [];
  if (obj['targets'] !== undefined) {
    if (!Array.isArray(obj['targets'])) {
      throw new InvalidParamsError('overseer_wait 的 targets 必须为数组。');
    }
    for (let i = 0; i < obj['targets'].length; i += 1) {
      const item = assertPlainObject(obj['targets'][i], `targets[${i}]`);
      const kind = item['kind'];
      if (kind === 'run') {
        assertClosedKeys(item, RUN_TARGET_KEYS, `targets[${i}]`);
        const runId = assertRequiredString(item['runId'], `targets[${i}].runId`);
        targets.push({ kind: 'run', runId });
      } else if (kind === 'case') {
        assertClosedKeys(item, CASE_TARGET_KEYS, `targets[${i}]`);
        const caseId = assertRequiredString(item['caseId'], `targets[${i}].caseId`);
        const segment = assertOptionalPositiveInt(item['segment'], `targets[${i}].segment`, 1);
        let waitId: string | undefined;
        if (item['waitId'] !== undefined) {
          if (typeof item['waitId'] !== 'string') {
            throw new InvalidParamsError(`targets[${i}].waitId 必须为字符串。`);
          }
          const parsed = parseWaitId(item['waitId']);
          if (!parsed) {
            throw new InvalidParamsError(
              `targets[${i}].waitId 格式非法（须为 <caseId>.s<正安全整数> 无前导零且 <= 280）：${item['waitId']}`,
            );
          }
          if (parsed.caseId !== caseId) {
            throw new InvalidParamsError(
              `targets[${i}] 的 caseId(${caseId}) 与 waitId(${item['waitId']}) 不一致。`,
            );
          }
          if (segment !== undefined && parsed.segment !== segment) {
            throw new InvalidParamsError(
              `targets[${i}] 的 segment(${segment}) 与 waitId(${item['waitId']}) 不一致。`,
            );
          }
          waitId = parsed.waitId;
        }
        const effectiveSegment = waitId ? parseWaitId(waitId)!.segment : segment;
        targets.push({
          kind: 'case',
          caseId,
          ...(effectiveSegment !== undefined ? { segment: effectiveSegment } : {}),
          ...(waitId !== undefined ? { waitId } : {}),
        });
      } else {
        throw new InvalidParamsError(`targets[${i}].kind 仅支持 'run' 或 'case'。`);
      }
    }
  }

  const requestIds: string[] = [];
  if (obj['requestIds'] !== undefined) {
    if (!Array.isArray(obj['requestIds'])) {
      throw new InvalidParamsError('overseer_wait 的 requestIds 必须为字符串数组。');
    }
    for (let i = 0; i < obj['requestIds'].length; i += 1) {
      requestIds.push(assertRequiredString(obj['requestIds'][i], `requestIds[${i}]`));
    }
  }

  const rawTotal = targets.length + requestIds.length;
  if (rawTotal < 1 || rawTotal > MAX_RAW_INPUT_ITEMS) {
    throw new InvalidParamsError(
      `overseer_wait 的 targets 与 requestIds 原始合计须在 1..${MAX_RAW_INPUT_ITEMS} 之间（当前 ${rawTotal}）。`,
    );
  }

  return { targets, requestIds, mode, timeoutSec };
}

const PROTOCOL_WAIT_SUGGESTED_SET: ReadonlySet<string> = new Set(PROTOCOL_SUGGESTED_ACTIONS);

/** 读边界动作归一化：主路径仅输出 PROTOCOL_SUGGESTED_ACTIONS，同 ipcMajor 旧 Sidecar 兼容转译 retry -> resume 并剔除 query_detail。 */
function normalizeWaitSuggestedActions(
  actions: readonly string[] | undefined,
): readonly ProtocolSuggestedAction[] {
  if (!actions || actions.length === 0) return [];
  const out: ProtocolSuggestedAction[] = [];
  const seen = new Set<string>();
  for (const raw of actions) {
    if (out.length >= 3) break;
    if (typeof raw !== 'string') continue;
    const mapped = raw === 'retry' ? 'resume' : raw;
    if (!PROTOCOL_WAIT_SUGGESTED_SET.has(mapped) || seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(mapped as ProtocolSuggestedAction);
  }
  return out;
}

export function buildCompactExit(
  caseSnap: CaseStatusSnapshotPort,
  anchorWaitId: string,
): WaitCompactExit | undefined {
  if (!caseSnap.exit) return undefined;
  const rawExit = caseSnap.exit as unknown as Record<string, unknown>;
  const exitClass: ExitClass = isExitClass(rawExit['class'])
    ? rawExit['class']
    : isExitClass(rawExit['exitClass'])
      ? rawExit['exitClass']
      : 'needs_ruling';
  const reason = caseSnap.exit.reason;
  const rawAnchor = rawExit['anchor'];
  let anchor: string | ProtocolExitAnchor;
  if (rawAnchor && typeof rawAnchor === 'object' && !Array.isArray(rawAnchor)) {
    anchor =
      parseProtocolExitFact({ class: exitClass, reason, anchor: rawAnchor })?.anchor ?? anchorWaitId;
  } else if (typeof rawAnchor === 'string' && rawAnchor.length > 0) {
    anchor = rawAnchor;
  } else {
    anchor = anchorWaitId;
  }
  const actions: readonly ProtocolSuggestedAction[] =
    caseSnap.state === 'closed'
      ? caseSnap.unresolvedRunIds.length > 0
        ? ['release']
        : []
      : normalizeWaitSuggestedActions(caseSnap.exit.suggestedActions);
  return {
    class: exitClass,
    reason,
    anchor,
    ...(actions.length > 0 ? { suggestedActions: actions } : {}),
  };
}

export function computeWaitCounts(items: readonly WaitItem[]): WaitCounts {
  let pending = 0;
  let settled = 0;
  let awaiting_human = 0;
  let superseded = 0;
  let error = 0;
  for (const item of items) {
    if (item.state === 'pending') pending += 1;
    else if (item.state === 'settled') settled += 1;
    else if (item.state === 'awaiting_human') awaiting_human += 1;
    else if (item.state === 'superseded') superseded += 1;
    else error += 1;
  }
  return {
    total: items.length,
    pending,
    settled,
    awaiting_human,
    superseded,
    error,
  };
}

export function isWaitSatisfied(items: readonly WaitItem[], mode: WaitMode): boolean {
  if (items.length === 0) return true;
  if (mode === 'any') {
    return items.some((item) => item.state !== 'pending');
  }
  return items.every((item) => item.state !== 'pending');
}

export class DeadlineExceededError extends Error {
  constructor(message = 'wait query deadline exceeded') {
    super(message);
    this.name = 'DeadlineExceededError';
  }
}

/** 严格按单调截止线约束单次后端查询：发起前与返回时双重核对截止线，超期一律拒收并吞掉滞后错误。 */
export function runWithDeadline<T>(
  factory: () => Promise<T>,
  deadlineMs: number,
  nowMs: () => number,
): Promise<T> {
  const remainingMs = deadlineMs - nowMs();
  if (remainingMs <= 0) {
    return Promise.reject(new DeadlineExceededError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new DeadlineExceededError());
    }, remainingMs);
    timer.unref?.();

    let p: Promise<T>;
    try {
      p = factory();
    } catch (err) {
      clearTimeout(timer);
      settled = true;
      reject(err);
      return;
    }

    p.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // 返回时刻再次复核单调截止线，严禁事件循环延迟或时钟推进后采纳超期终核结果
        if (nowMs() > deadlineMs) {
          reject(new DeadlineExceededError());
          return;
        }
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function createSignalDirectoryWatcher(signalsDir: string | undefined): {
  waitForSignal(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  close(): void;
} {
  let watcher: fs.FSWatcher | null = null;
  let pendingWake = false;
  let wakeWaiter: (() => void) | null = null;

  const triggerWake = () => {
    if (wakeWaiter) {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn();
    } else {
      pendingWake = true;
    }
  };

  if (signalsDir) {
    try {
      fs.mkdirSync(signalsDir, { recursive: true });
      watcher = fs.watch(signalsDir, () => {
        triggerWake();
      });
      watcher.on('error', () => {
        // 监听降级由慢速轮询兜底
      });
    } catch {
      watcher = null;
    }
  }

  return {
    waitForSignal(timeoutMs: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.resolve();
      if (pendingWake) {
        pendingWake = false;
        return Promise.resolve();
      }
      if (timeoutMs <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (wakeWaiter === finish) {
            wakeWaiter = null;
          }
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        wakeWaiter = finish;
        signal?.addEventListener('abort', finish, { once: true });
      });
    },
    close(): void {
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // 忽略关闭异常
        }
        watcher = null;
      }
      if (wakeWaiter) {
        const fn = wakeWaiter;
        wakeWaiter = null;
        fn();
      }
    },
  };
}
