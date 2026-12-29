// packages/store/src/legacy-payloads.ts — 历史载荷归一化与临时绑定清洗纯函数叶子模块（零反向依赖）

import type { PendingWake } from '@ovsr/protocol';

const CODEX_THREAD_KEY_PREFIX = 'codex-thread:' as const;
const SEGMENT_WAIT_ID_RE = /^(.+)\.s([1-9]\d*)$/;

function toWakeIsoTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      if (/^\d{11,16}$/.test(trimmed)) {
        const ms = Number(trimmed);
        if (Number.isFinite(ms)) return new Date(ms).toISOString();
      }
      return trimmed;
    }
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return fallbackIso;
}

/** 判断交付帖载荷是否有效：同时兼容 v5 `effective: false` 与 v4.3.0 `isValidDelivery: false`。 */
export function isEffectiveDeliveryPayload(payload: Readonly<Record<string, unknown>>): boolean {
  return payload['effective'] !== false && payload['isValidDelivery'] !== false;
}

/** 读投影归一交付帖载荷：若明确 `isValidDelivery === false` 且缺 `effective`，补标 `effective: false` 并保留原追溯字段。 */
export function normalizeDeliveryPayloadOnRead<T extends Readonly<Record<string, unknown>>>(
  payload: T,
): T {
  if (payload['isValidDelivery'] === false && payload['effective'] === undefined) {
    return { ...payload, effective: false };
  }
  return payload;
}

/**
 * 归一单条 pendingWakes 记录：
 * - 兼容原生 v5 `PendingWake`（保留原 key，并将历史段级 `status: 'awaiting_human'` 归一为 `'standby'`）；
 * - 兼容 v4 旧形态 `{ waitId, runId?, status, endedAt }`（毫秒时间戳转 ISO，兼容 v4 segment wake 含 `runId === waitId` 且无 `revision`）：
 *   - `waitId` 匹配 `*.s<N>` 或 `status ∈ {'awaiting_human', 'standby'}` -> 归一为 `scope: 'segment', status: 'standby'` 与稳定历史 key `legacy-segment:${waitId}:${status}`（保原 key 供清除）；
 *   - 其余 -> 归一为 `scope: 'run'` 与原生 key `run:${runId}:${status}`。
 */
export function normalizePendingWakeEntry(
  raw: unknown,
  fallbackCaseId: string,
  fallbackIso: string,
): PendingWake | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawKey = typeof obj['key'] === 'string' && obj['key'].trim().length > 0 ? obj['key'].trim() : null;
  const rawScope = obj['scope'];
  const rawWaitId =
    typeof obj['waitId'] === 'string' && obj['waitId'].trim().length > 0 ? obj['waitId'].trim() : null;
  const rawRunId =
    typeof obj['runId'] === 'string' && obj['runId'].trim().length > 0 ? obj['runId'].trim() : null;
  const rawStatus =
    typeof obj['status'] === 'string' && obj['status'].trim().length > 0 ? obj['status'].trim() : null;
  const rawReason =
    typeof obj['reason'] === 'string' && obj['reason'].trim().length > 0 ? obj['reason'].trim() : null;
  const createdAt = toWakeIsoTimestamp(obj['createdAt'] ?? obj['endedAt'], fallbackIso);

  // 1. 原生 v5 PendingWake（保留原 key）
  if (rawKey && (rawScope === 'run' || rawScope === 'segment')) {
    if (rawScope === 'run') {
      const runId = rawRunId ?? rawWaitId;
      if (!runId) return null;
      return {
        key: rawKey,
        scope: 'run',
        runId,
        status: 'unknown',
        reason: rawReason ?? 'handle_lost',
        createdAt,
      };
    }

    const segMatch = rawWaitId ? SEGMENT_WAIT_ID_RE.exec(rawWaitId) : null;
    const caseId =
      typeof obj['caseId'] === 'string' && obj['caseId'].trim().length > 0
        ? obj['caseId'].trim()
        : (segMatch?.[1] ?? fallbackCaseId);
    const segment =
      typeof obj['segment'] === 'number' && Number.isSafeInteger(obj['segment']) && obj['segment'] >= 1
        ? obj['segment']
        : segMatch
          ? Number(segMatch[2])
          : 1;
    const waitId = rawWaitId ?? `${caseId}.s${segment}`;
    return {
      key: rawKey,
      scope: 'segment',
      waitId,
      caseId,
      segment,
      status: 'standby',
      reason: rawReason ?? 'handle_lost',
      createdAt,
    };
  }

  // 2. 兼容 v4 旧形态 { waitId, runId?, status, endedAt }
  const anchorId = rawWaitId ?? rawRunId;
  if (!anchorId) return null;

  const segMatch = SEGMENT_WAIT_ID_RE.exec(anchorId);
  const isSegment = segMatch !== null || rawStatus === 'awaiting_human' || rawStatus === 'standby';

  if (isSegment) {
    const caseId =
      typeof obj['caseId'] === 'string' && obj['caseId'].trim().length > 0
        ? obj['caseId'].trim()
        : (segMatch?.[1] ?? fallbackCaseId);
    const segment =
      typeof obj['segment'] === 'number' && Number.isSafeInteger(obj['segment']) && obj['segment'] >= 1
        ? obj['segment']
        : segMatch
          ? Number(segMatch[2])
          : 1;
    const waitId = rawWaitId ?? (segMatch ? anchorId : `${caseId}.s${segment}`);
    const statusForKey = rawStatus ?? 'standby';
    return {
      key: rawKey ?? `legacy-segment:${waitId}:${statusForKey}`,
      scope: 'segment',
      waitId,
      caseId,
      segment,
      status: 'standby',
      reason: rawReason ?? 'handle_lost',
      createdAt,
    };
  }

  const runId = rawRunId ?? anchorId;
  const statusForKey = rawStatus ?? 'unknown';
  return {
    key: rawKey ?? `run:${runId}:${statusForKey}`,
    scope: 'run',
    runId,
    status: 'unknown',
    reason: rawReason ?? 'handle_lost',
    createdAt,
  };
}

/** 计算 pendingWake 逻辑身份去重键（不依赖变动 revision，同段旧 awaiting_human 与新 standby 统一去重），供 recoverTx 双分支防重复追加。 */
export function getPendingWakeLogicalId(wake: PendingWake): string {
  if (wake.scope === 'run') {
    return `run:${wake.runId}:${wake.status}`;
  }
  const normalizedStatus = (wake.status as string) === 'awaiting_human' ? 'standby' : wake.status;
  return `segment:${wake.waitId}:${normalizedStatus}`;
}

/** 批量归一 pendingWakes 并按逻辑身份去重（保留首次出现条目）。 */
export function normalizePendingWakesList(
  rawList: unknown,
  fallbackCaseId: string,
  fallbackIso: string,
): PendingWake[] {
  if (!Array.isArray(rawList)) return [];
  const normalized: PendingWake[] = [];
  const seenLogicalIds = new Set<string>();
  for (const raw of rawList) {
    const wake = normalizePendingWakeEntry(raw, fallbackCaseId, fallbackIso);
    if (!wake) continue;
    const logicalId = getPendingWakeLogicalId(wake);
    if (seenLogicalIds.has(logicalId)) continue;
    seenLogicalIds.add(logicalId);
    normalized.push(wake);
  }
  return normalized;
}

/** 读投影归一 Case config 中的 pendingWakes（兼容历史 awaiting_human、保留原 key 并按逻辑身份去重）。 */
export function normalizeCaseConfigOnRead(
  config: Readonly<Record<string, unknown>>,
  caseId: string,
  fallbackIso: string,
): Record<string, unknown> {
  if (!Array.isArray(config['pendingWakes'])) return { ...config };
  return {
    ...config,
    pendingWakes: normalizePendingWakesList(config['pendingWakes'], caseId, fallbackIso),
  };
}

/**
 * 外部视角临时轮绑定剥离（单源复用：`queries.ts#queryRunDetailRead` 与 `board-projection.ts`）：
 * 剥离 `binding.threadId`、`codex-thread:` 前缀的 `binding.sessionKey` 与顶层 `sessionKey`。
 */
export function stripEphemeralBindingForExternal(
  binding: Readonly<Record<string, unknown>>,
  topSessionKey: string | null,
): {
  readonly binding: Record<string, unknown>;
  readonly sessionKey: string | null;
} {
  const cleanBinding: Record<string, unknown> = { ...binding };
  delete cleanBinding['threadId'];
  if (
    typeof cleanBinding['sessionKey'] === 'string' &&
    cleanBinding['sessionKey'].startsWith(CODEX_THREAD_KEY_PREFIX)
  ) {
    delete cleanBinding['sessionKey'];
  }
  const cleanSessionKey =
    typeof topSessionKey === 'string' && topSessionKey.startsWith(CODEX_THREAD_KEY_PREFIX)
      ? null
      : topSessionKey;
  return {
    binding: cleanBinding,
    sessionKey: cleanSessionKey,
  };
}

/**
 * 外部视角临时轮 input 剥离（单源复用：`queries.ts#queryRunDetailRead` 与 `board-projection.ts`）：
 * 仅剥离 `input.threadId` 与 `codex-thread:` 前缀的 `input.sessionKey`，保留内部库值供规划器读取。
 */
export function stripEphemeralInputForExternal(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...input };
  delete clean['threadId'];
  if (
    typeof clean['sessionKey'] === 'string' &&
    clean['sessionKey'].startsWith(CODEX_THREAD_KEY_PREFIX)
  ) {
    delete clean['sessionKey'];
  }
  return clean;
}
