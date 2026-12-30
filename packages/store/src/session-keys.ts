// packages/store/src/session-keys.ts — 资源互斥键规范化（codex-thread:<id> 等价）、双键/待绑定线程核验与跨案线程保护

import { ContractError, ERROR_CODES, isActiveRunStatus, isEphemeralRun } from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';

export const CODEX_THREAD_KEY_PREFIX = 'codex-thread:' as const;

/**
 * 规范化 sessionKey：
 * - 空/纯空白 -> null；
 * - 含冒号的业务键（如 codex-thread:<id>、agy-dir:<case>:<slot>、custom:key）原样保留；
 * - Codex 裸线程键（无冒号）规范化为 codex-thread:<id>（与历史裸键等价）；非 Codex 自定义裸键原样保留。
 */
export function normalizeSessionResourceKey(
  value: string | null | undefined,
  adapter?: string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.includes(':')) return trimmed;
  return adapter === 'codex-gpt' ? `${CODEX_THREAD_KEY_PREFIX}${trimmed}` : trimmed;
}

export function extractCodexThreadIdFromKey(
  key: string | null | undefined,
  adapter?: string,
): string | null {
  if (typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith(CODEX_THREAD_KEY_PREFIX)) {
    const rest = trimmed.slice(CODEX_THREAD_KEY_PREFIX.length).trim();
    return rest.length > 0 ? rest : null;
  }
  return adapter === 'codex-gpt' && !trimmed.includes(':') ? trimmed : null;
}

export function normalizeMemoryResourceKey(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface KeyConflictCheckItem {
  readonly adapter?: string;
  readonly memberId?: string;
  /** V6 运行期 Worker 实例 ID（wrk-<uuid>）：仅用于步骤 3 豁免同一 Worker 跨房已释放历史行，步骤 2 全局 released_at IS NULL 零豁免。 */
  readonly workerInstanceId?: string | null;
  readonly sessionKey?: string | null;
  readonly pendingThreadId?: string | null;
  readonly memoryKey?: string | null;
}

export interface KeyConflictCheckOptions {
  readonly currentCaseId?: string;
  readonly excludeRunId?: string;
}

function throwSessionBusy(
  message: string,
  details: Readonly<Record<string, unknown>>,
): never {
  throw new ContractError(ERROR_CODES.BUSY, message, {
    reason: 'session_busy',
    details: { reason: 'session_busy', ...details },
  });
}

function throwMemoryBusy(
  message: string,
  details: Readonly<Record<string, unknown>>,
): never {
  throw new ContractError(ERROR_CODES.BUSY, message, {
    reason: 'memory_busy',
    details: { reason: 'memory_busy', ...details },
  });
}

function collectThreadCandidates(item: KeyConflictCheckItem): {
  readonly normSessionKey: string | null;
  readonly threadIds: readonly string[];
  readonly requiresCrossCaseCheck: boolean;
} {
  const normSessionKey = normalizeSessionResourceKey(item.sessionKey, item.adapter);
  const tids = new Set<string>();
  const fromKey = extractCodexThreadIdFromKey(normSessionKey, item.adapter);
  if (fromKey) tids.add(fromKey);
  if (typeof item.pendingThreadId === 'string' && item.pendingThreadId.trim().length > 0) {
    tids.add(item.pendingThreadId.trim());
  }
  const requiresCrossCaseCheck =
    tids.size > 0 ||
    item.adapter === 'codex-gpt' ||
    Boolean(normSessionKey && normSessionKey.startsWith(CODEX_THREAD_KEY_PREFIX));
  return { normSessionKey, threadIds: [...tids], requiresCrossCaseCheck };
}

function dedupeNonEmpty(values: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const val of values) {
    if (typeof val !== 'string' || val.length === 0 || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

interface ActiveConflictRow {
  readonly id: string;
  readonly case_id: string;
  readonly status: string;
}

/**
 * 参照 workspace-locks.ts 分类未释放冲突行：
 * - 含任一非 unknown 活跃运行（starting/running/stopping） -> next: 'wait'；
 * - 全部冲突行均为未释放 unknown 占位（无活跃运行且无其他异常终态） -> next: 'release'；
 * - 其余混合/遗留异常态 -> next: 'query_status'。
 */
function classifyActiveConflictRows(rows: readonly ActiveConflictRow[]): {
  readonly conflictingRunIds: readonly string[];
  readonly conflictingCaseIds: readonly string[];
  readonly unresolvedRunIds: readonly string[];
  readonly pureUnresolvedUnknown: boolean;
  readonly next: 'wait' | 'release' | 'query_status';
} {
  const conflictingRunIds = dedupeNonEmpty(rows.map((r) => r.id));
  const conflictingCaseIds = dedupeNonEmpty(rows.map((r) => r.case_id));
  const unresolvedRunIds = dedupeNonEmpty(
    rows.filter((r) => r.status === 'unknown').map((r) => r.id),
  );
  const hasActiveRun = rows.some((r) => isActiveRunStatus(r.status));
  const pureUnresolvedUnknown =
    !hasActiveRun &&
    unresolvedRunIds.length > 0 &&
    unresolvedRunIds.length === conflictingRunIds.length;
  const next: 'wait' | 'release' | 'query_status' = hasActiveRun
    ? 'wait'
    : pureUnresolvedUnknown
      ? 'release'
      : 'query_status';
  return {
    conflictingRunIds,
    conflictingCaseIds,
    unresolvedRunIds,
    pureUnresolvedUnknown,
    next,
  };
}

/**
 * 统一核验显式 sessionKey、已绑定 threadId、pendingThreadId 与 memoryKey 互斥：
 * 1. 同批重复校验（含裸键与 codex-thread:<id> 等价）；
 * 2. 活跃及未释放 Run（released_at IS NULL）冲突校验；
 * 3. 跨案保护：其他未闭案或含未释放 unknown 的闭案之持久历史 Run 与成员名册占用校验。
 */
export function checkSessionAndMemoryConflicts(
  db: SqliteDatabaseLike,
  items: readonly KeyConflictCheckItem[],
  options: KeyConflictCheckOptions = {},
): void {
  const seenSessionKeys = new Set<string>();
  const seenThreadIds = new Set<string>();
  const seenMemoryKeys = new Set<string>();

  const excludeRunId = options.excludeRunId;
  const currentCaseId = options.currentCaseId;

  for (const item of items) {
    const { normSessionKey, threadIds, requiresCrossCaseCheck } = collectThreadCandidates(item);
    const memoryKey = normalizeMemoryResourceKey(item.memoryKey);

    // 1. 同批重复
    if (normSessionKey) {
      if (seenSessionKeys.has(normSessionKey)) {
        throwSessionBusy(`批次内 session_key 重复：${normSessionKey}`, { sessionKey: normSessionKey });
      }
      seenSessionKeys.add(normSessionKey);
    }
    for (const tid of threadIds) {
      if (seenThreadIds.has(tid)) {
        throwSessionBusy(`批次内 Codex 线程重复：${tid}`, {
          sessionKey: `${CODEX_THREAD_KEY_PREFIX}${tid}`,
          threadId: tid,
        });
      }
      seenThreadIds.add(tid);
    }
    if (memoryKey) {
      if (seenMemoryKeys.has(memoryKey)) {
        throwMemoryBusy(`批次内 memory_key 重复：${memoryKey}`, { memoryKey });
      }
      seenMemoryKeys.add(memoryKey);
    }

    // 2. 活跃或未释放 Run（released_at IS NULL；临时 ephemeral 轮按隔离语义不抢占持久线程归属）
    // 合并同一请求项在 session_key 与全部候选 threadId 命中的所有冲突行，统一做活跃/纯 unknown 分类
    type SessionConflictRow = {
      id: string;
      case_id: string;
      adapter: string;
      session_key: string | null;
      status: string;
      input_json: string;
      binding_json: string;
    };
    const mergedSessionConflicts = new Map<string, SessionConflictRow>();
    let firstSessionKeyHit: string | null = null;
    let firstThreadIdHit: string | null = null;

    if (normSessionKey) {
      const bareFromKey = extractCodexThreadIdFromKey(normSessionKey, item.adapter);
      const rawActiveRows = (
        bareFromKey
          ? db
              .prepare(
                `SELECT id, case_id, adapter, session_key, status, input_json, binding_json FROM runs
                 WHERE released_at IS NULL
                   AND (
                     session_key = ?
                     OR session_key = ?
                     OR json_extract(binding_json, '$.threadId') = ?
                     OR json_extract(binding_json, '$.pendingThreadId') = ?
                   )
                   ${excludeRunId ? 'AND id != ?' : ''}
                 ORDER BY id ASC`,
              )
              .all(
                ...(excludeRunId
                  ? [normSessionKey, bareFromKey, bareFromKey, bareFromKey, excludeRunId]
                  : [normSessionKey, bareFromKey, bareFromKey, bareFromKey]),
              )
          : db
              .prepare(
                `SELECT id, case_id, adapter, session_key, status, input_json, binding_json FROM runs
                 WHERE released_at IS NULL
                   AND session_key = ?
                   ${excludeRunId ? 'AND id != ?' : ''}
                 ORDER BY id ASC`,
              )
              .all(...(excludeRunId ? [normSessionKey, excludeRunId] : [normSessionKey]))
      ) as SessionConflictRow[];
      const activeRows = bareFromKey
        ? rawActiveRows.filter((r) => {
            if (r.session_key === normSessionKey || r.session_key === bareFromKey) return true;
            return !isEphemeralRun({
              adapter: r.adapter,
              input: parseJsonObject(r.input_json),
              binding: parseJsonObject(r.binding_json),
            });
          })
        : rawActiveRows;
      if (activeRows.length > 0) {
        firstSessionKeyHit = normSessionKey;
        for (const r of activeRows) mergedSessionConflicts.set(r.id, r);
      }
    }

    for (const tid of threadIds) {
      const canonicalTidKey = `${CODEX_THREAD_KEY_PREFIX}${tid}`;
      const rawTidRows = db
        .prepare(
          `SELECT id, case_id, adapter, session_key, status, input_json, binding_json FROM runs
           WHERE released_at IS NULL
             AND (
               session_key = ?
               OR session_key = ?
               OR json_extract(binding_json, '$.threadId') = ?
               OR json_extract(binding_json, '$.pendingThreadId') = ?
             )
             ${excludeRunId ? 'AND id != ?' : ''}
           ORDER BY id ASC`,
        )
        .all(
          ...(excludeRunId
            ? [canonicalTidKey, tid, tid, tid, excludeRunId]
            : [canonicalTidKey, tid, tid, tid]),
        ) as SessionConflictRow[];
      const activeTidRows = rawTidRows.filter((r) => {
        if (r.session_key === canonicalTidKey || r.session_key === tid) return true;
        return !isEphemeralRun({
          adapter: r.adapter,
          input: parseJsonObject(r.input_json),
          binding: parseJsonObject(r.binding_json),
        });
      });
      if (activeTidRows.length > 0) {
        if (firstThreadIdHit === null) firstThreadIdHit = tid;
        for (const r of activeTidRows) mergedSessionConflicts.set(r.id, r);
      }
    }

    if (mergedSessionConflicts.size > 0) {
      const allConflictRows = [...mergedSessionConflicts.values()];
      const classified = classifyActiveConflictRows(allConflictRows);
      const effectiveSessionKey =
        firstSessionKeyHit ?? `${CODEX_THREAD_KEY_PREFIX}${firstThreadIdHit!}`;
      const msg =
        firstSessionKeyHit && firstThreadIdHit
          ? classified.pureUnresolvedUnknown
            ? `session_key（${firstSessionKeyHit}）与 Codex 线程（${firstThreadIdHit}）当前仅被未释放 unknown 占位；请先核实停稳后显式 release 再复用。`
            : `session_key（${firstSessionKeyHit}）或 Codex 线程（${firstThreadIdHit}）已被未释放运行占用`
          : firstSessionKeyHit
            ? classified.pureUnresolvedUnknown
              ? `session_key 当前仅被未释放 unknown 占位：${firstSessionKeyHit}；请先核实停稳后显式 release 再复用。`
              : `session_key 已被未释放运行占用：${firstSessionKeyHit}`
            : classified.pureUnresolvedUnknown
              ? `Codex 线程当前仅被未释放 unknown 占位：${firstThreadIdHit!}；请先核实停稳后显式 release 再复用。`
              : `Codex 线程已被未释放运行占用：${firstThreadIdHit!}`;
      throwSessionBusy(msg, {
        sessionKey: effectiveSessionKey,
        ...(firstThreadIdHit ? { threadId: firstThreadIdHit } : {}),
        next: classified.next,
        ...(classified.conflictingRunIds.length > 0
          ? { conflictingRunIds: classified.conflictingRunIds }
          : {}),
        ...(classified.conflictingCaseIds.length > 0
          ? { conflictingCaseIds: classified.conflictingCaseIds }
          : {}),
        ...(classified.unresolvedRunIds.length > 0
          ? { unresolvedRunIds: classified.unresolvedRunIds }
          : {}),
      });
    }

    if (memoryKey) {
      const activeMemRows = db
        .prepare(
          `SELECT id, case_id, status FROM runs
           WHERE memory_key = ? AND released_at IS NULL
             ${excludeRunId ? 'AND id != ?' : ''}
           ORDER BY id ASC`,
        )
        .all(...(excludeRunId ? [memoryKey, excludeRunId] : [memoryKey])) as ActiveConflictRow[];
      if (activeMemRows.length > 0) {
        const classified = classifyActiveConflictRows(activeMemRows);
        throwMemoryBusy(
          classified.pureUnresolvedUnknown
            ? `memory_key 当前仅被未释放 unknown 占位：${memoryKey}；请先核实停稳后显式 release 再复用。`
            : `memory_key 已被未释放运行占用：${memoryKey}`,
          {
            memoryKey,
            next: classified.next,
            ...(classified.conflictingRunIds.length > 0
              ? { conflictingRunIds: classified.conflictingRunIds }
              : {}),
            ...(classified.conflictingCaseIds.length > 0
              ? { conflictingCaseIds: classified.conflictingCaseIds }
              : {}),
            ...(classified.unresolvedRunIds.length > 0
              ? { unresolvedRunIds: classified.unresolvedRunIds }
              : {}),
          },
        );
      }
    }

    // 3. 跨案及同案异成员保护：Codex 线程/会话键禁止跨案抢占或同案其他成员抢占（同一 V6 workerInstanceId 跨房已释放行显式放行）
    const itemWorkerInstanceId =
      typeof item.workerInstanceId === 'string' && item.workerInstanceId.trim().length > 0
        ? item.workerInstanceId.trim()
        : null;
    if (requiresCrossCaseCheck && (normSessionKey || threadIds.length > 0)) {
      const otherCases = db
        .prepare(
          `SELECT id, members_json FROM cases c
           WHERE (${currentCaseId ? 'c.id != ?' : '1=1'})
             AND (
               c.state != 'closed'
               OR EXISTS (
                 SELECT 1 FROM runs u
                 WHERE u.case_id = c.id AND u.status = 'unknown' AND u.released_at IS NULL
               )
             )`,
        )
        .all(...(currentCaseId ? [currentCaseId] : [])) as Array<{ id: string; members_json: string }>;

      const casesToInspect: Array<{ id: string; members_json: string; sameCase: boolean }> =
        otherCases.map((oc) => ({ ...oc, sameCase: false }));
      if (currentCaseId && item.memberId) {
        const curCase = db
          .prepare(`SELECT id, members_json FROM cases WHERE id = ?`)
          .get(currentCaseId) as { id: string; members_json: string } | undefined;
        if (curCase) casesToInspect.push({ ...curCase, sameCase: true });
      }

      for (const oc of casesToInspect) {
        // 3a. 成员名册声明保护（同案仅检查异成员；跨房同一 workerInstanceId 豁免）
        const members = parseJsonArray<Record<string, unknown>>(oc.members_json);
        for (const m of members) {
          const mId = typeof m['id'] === 'string' ? m['id'] : undefined;
          if (oc.sameCase && mId === item.memberId) continue;
          const mWorkerInstanceId =
            typeof m['workerInstanceId'] === 'string' && m['workerInstanceId'].trim().length > 0
              ? m['workerInstanceId'].trim()
              : null;
          if (
            !oc.sameCase &&
            itemWorkerInstanceId !== null &&
            (oc.id === itemWorkerInstanceId || mWorkerInstanceId === itemWorkerInstanceId)
          ) {
            continue;
          }
          const mAdapter = typeof m['adapter'] === 'string' ? m['adapter'] : undefined;
          const mKey = normalizeSessionResourceKey(
            typeof m['sessionKey'] === 'string' ? m['sessionKey'] : null,
            mAdapter,
          );
          const mTids = new Set<string>();
          if (typeof m['threadId'] === 'string' && m['threadId'].trim().length > 0) {
            mTids.add(m['threadId'].trim());
          }
          const mKeyTid = extractCodexThreadIdFromKey(mKey, mAdapter);
          if (mKeyTid) mTids.add(mKeyTid);
          if (normSessionKey && mKey && mKey === normSessionKey) {
            throwSessionBusy(
              oc.sameCase
                ? `session_key 归属同案其他成员名册：${normSessionKey}`
                : `session_key 归属其他活跃/未闭案成员名册：${normSessionKey}`,
              { sessionKey: normSessionKey, conflictingCaseIds: [oc.id] },
            );
          }
          const matchedTid = threadIds.find((tid) => mTids.has(tid));
          if (matchedTid) {
            throwSessionBusy(
              oc.sameCase
                ? `Codex 线程归属同案其他成员名册：${matchedTid}`
                : `Codex 线程归属其他活跃/未闭案成员名册：${matchedTid}`,
              { sessionKey: `${CODEX_THREAD_KEY_PREFIX}${matchedTid}`, threadId: matchedTid, conflictingCaseIds: [oc.id] },
            );
          }
        }

        // 3b. 历史持久 Run（与查询共用历史持久语义；已释放行若归属同一 workerInstanceId 跨房放行，未释放行零豁免）
        const otherRuns = db
          .prepare(
            `SELECT id, member_id, adapter, session_key, status, released_at, input_json, execution_json, binding_json FROM runs
             WHERE case_id = ? ${excludeRunId ? 'AND id != ?' : ''}
             ORDER BY id ASC`,
          )
          .all(...(excludeRunId ? [oc.id, excludeRunId] : [oc.id])) as Array<{
          id: string;
          member_id: string;
          adapter: string;
          session_key: string | null;
          status: string;
          released_at: string | null;
          input_json: string;
          execution_json: string;
          binding_json: string;
        }>;

        for (const r of otherRuns) {
          if (oc.sameCase && r.member_id === item.memberId) continue;
          if (!oc.sameCase && r.released_at !== null && itemWorkerInstanceId !== null) {
            const runExec = parseJsonObject(r.execution_json);
            const runWorkerInstanceId =
              typeof runExec['workerInstanceId'] === 'string' && runExec['workerInstanceId'].trim().length > 0
                ? runExec['workerInstanceId'].trim()
                : null;
            if (oc.id === itemWorkerInstanceId || runWorkerInstanceId === itemWorkerInstanceId) {
              continue;
            }
          }
          const { binding: bind, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
            case_id: oc.id,
            adapter: r.adapter,
            input_json: r.input_json,
            binding_json: r.binding_json,
          });
          if (isEphemeral) continue;
          const rKey = normalizeSessionResourceKey(r.session_key, r.adapter);
          const rBoundTid =
            typeof bind['threadId'] === 'string' && bind['threadId'].trim().length > 0
              ? bind['threadId'].trim()
              : null;
          const rPendingTid =
            typeof bind['pendingThreadId'] === 'string' && bind['pendingThreadId'].trim().length > 0
              ? bind['pendingThreadId'].trim()
              : null;
          const rKeyTid = extractCodexThreadIdFromKey(rKey, r.adapter);
          const isUnresolvedUnknown = r.status === 'unknown' && r.released_at === null;
          const histNext: 'wait' | 'release' | 'query_status' = isActiveRunStatus(r.status)
            ? 'wait'
            : isUnresolvedUnknown
              ? 'release'
              : 'query_status';

          if (normSessionKey && rKey && rKey === normSessionKey) {
            throwSessionBusy(
              isUnresolvedUnknown
                ? `session_key 当前仅被未释放 unknown 占位：${normSessionKey}；请先核实停稳后显式 release 再复用。`
                : oc.sameCase
                  ? `session_key 已被同案其他成员持久运行占用：${normSessionKey}`
                  : `session_key 已被其他未闭案持久运行占用：${normSessionKey}`,
              {
                sessionKey: normSessionKey,
                next: histNext,
                conflictingRunIds: [r.id],
                conflictingCaseIds: [oc.id],
                ...(isUnresolvedUnknown ? { unresolvedRunIds: [r.id] } : {}),
              },
            );
          }
          for (const tid of threadIds) {
            if (rBoundTid === tid || rPendingTid === tid || rKeyTid === tid) {
              throwSessionBusy(
                isUnresolvedUnknown
                  ? `Codex 线程当前仅被未释放 unknown 占位：${tid}；请先核实停稳后显式 release 再复用。`
                  : oc.sameCase
                    ? `Codex 线程 ${tid} 已被同案其他成员持久运行占用。`
                    : `Codex 线程 ${tid} 已被其他未闭案持久运行占用。`,
                {
                  sessionKey: `${CODEX_THREAD_KEY_PREFIX}${tid}`,
                  threadId: tid,
                  next: histNext,
                  conflictingRunIds: [r.id],
                  conflictingCaseIds: [oc.id],
                  ...(isUnresolvedUnknown ? { unresolvedRunIds: [r.id] } : {}),
                },
              );
            }
          }
        }
      }
    }
  }
}

/**
 * 提取成员显式 sessionKey（优先级：当前 Run 显式冻结键 > 原始 start 控制帖 > V6 cases.members_json；
 * Codex 裸键规范为 codex-thread:<id>）。
 */
export function extractExplicitSessionKeyFromStartPost(
  db: SqliteDatabaseLike,
  caseId: string,
  memberId: string,
  memberIndex: number,
  rosterLength: number,
  adapter?: string,
  runId?: string,
): string | null {
  if (typeof runId === 'string' && runId.trim().length > 0) {
    const runRow = db
      .prepare(`SELECT adapter, input_json, trigger_post_id FROM runs WHERE id = ? AND case_id = ?`)
      .get(runId.trim(), caseId) as
      | { adapter: string; input_json: string; trigger_post_id: number | null }
      | undefined;
    if (runRow) {
      const effAdapter = adapter ?? runRow.adapter;
      const runInput = parseJsonObject(runRow.input_json);
      if (typeof runInput['sessionKey'] === 'string' && runInput['sessionKey'].trim().length > 0) {
        return normalizeSessionResourceKey(runInput['sessionKey'], effAdapter);
      }
      if (runRow.trigger_post_id !== null) {
        const trigRow = db
          .prepare(`SELECT kind, payload_json FROM posts WHERE id = ? AND case_id = ?`)
          .get(runRow.trigger_post_id, caseId) as { kind: string; payload_json: string } | undefined;
        if (trigRow && trigRow.kind === 'control') {
          const trigPayload = parseJsonObject(trigRow.payload_json);
          if (
            trigPayload['action'] === 'dispatch' &&
            typeof trigPayload['sessionKey'] === 'string' &&
            trigPayload['sessionKey'].trim().length > 0
          ) {
            return normalizeSessionResourceKey(trigPayload['sessionKey'], effAdapter);
          }
        }
      }
    }
  }

  const row = db
    .prepare(
      `SELECT payload_json FROM posts
       WHERE case_id = ? AND kind = 'control'
         AND json_extract(payload_json, '$.action') = 'start'
       ORDER BY id ASC LIMIT 1`,
    )
    .get(caseId) as { payload_json: string } | undefined;
  if (row) {
    const payload = parseJsonObject(row.payload_json);
    const intent = payload['intent'];
    if (intent && typeof intent === 'object' && !Array.isArray(intent)) {
      const intentObj = intent as Record<string, unknown>;
      if (Array.isArray(intentObj['members'])) {
        const members = intentObj['members'] as Array<Record<string, unknown>>;
        const byId = members.find((m) => m && typeof m === 'object' && m['id'] === memberId);
        const chosen =
          byId ??
          (members.length === rosterLength && memberIndex >= 0 && memberIndex < members.length
            ? members[memberIndex]
            : undefined);
        if (chosen && typeof chosen['sessionKey'] === 'string') {
          const effAdapter = adapter ?? (typeof chosen['adapter'] === 'string' ? chosen['adapter'] : undefined);
          return normalizeSessionResourceKey(chosen['sessionKey'], effAdapter);
        }
      }
      if (typeof intentObj['sessionKey'] === 'string') {
        const effAdapter = adapter ?? (typeof intentObj['adapter'] === 'string' ? intentObj['adapter'] : undefined);
        return normalizeSessionResourceKey(intentObj['sessionKey'], effAdapter);
      }
    }
  }

  // V6 Worker（action='dispatch'）与 V6 Case（action='open'/step addMembers）将显式 sessionKey 持久化于 cases.members_json
  const caseRow = db
    .prepare(`SELECT members_json FROM cases WHERE id = ?`)
    .get(caseId) as { members_json: string } | undefined;
  if (!caseRow) return null;
  const roster = parseJsonArray<Record<string, unknown>>(caseRow.members_json);
  const byId = roster.find((m) => m && typeof m === 'object' && m['id'] === memberId);
  const chosen =
    byId ??
    (roster.length === rosterLength && memberIndex >= 0 && memberIndex < roster.length
      ? roster[memberIndex]
      : undefined);
  if (chosen && typeof chosen['sessionKey'] === 'string') {
    const effAdapter = adapter ?? (typeof chosen['adapter'] === 'string' ? chosen['adapter'] : undefined);
    return normalizeSessionResourceKey(chosen['sessionKey'], effAdapter);
  }
  return null;
}
