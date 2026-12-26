// packages/store/src/session-keys.ts — 资源互斥键规范化（codex-thread:<id> 等价）、双键/待绑定线程核验与跨案线程保护

import { ContractError, ERROR_CODES, isActiveRunStatus, isEphemeralRun } from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import { buildBlindVisibilityContext, type BlindVisibilityContext } from './visibility.ts';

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
 * 参照 workspace-locks.ts 分类未释放冲突行（仅在非盲审隐藏分支调用）：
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

function collectBlindProtectedMemberIds(
  db: SqliteDatabaseLike,
  caseId: string,
  vis: BlindVisibilityContext,
): ReadonlySet<string> {
  const protectedMembers = new Set<string>();
  if (!vis.blindReviewPending && !vis.blockingBlind.blocked) {
    return protectedMembers;
  }

  const solicitIds = [...vis.unpublishedSolicitIds];
  if (solicitIds.length > 0) {
    const placeholders = solicitIds.map(() => '?').join(', ');
    const solicitRows = db
      .prepare(
        `SELECT to_members_json FROM posts
         WHERE case_id = ? AND id IN (${placeholders})`,
      )
      .all(caseId, ...solicitIds) as Array<{ to_members_json: string | null }>;
    for (const row of solicitRows) {
      for (const mId of parseJsonArray<string>(row.to_members_json)) {
        if (typeof mId === 'string' && mId.length > 0) {
          protectedMembers.add(mId);
        }
      }
    }
  }

  const hiddenRunIds = [...vis.hiddenRunIds];
  if (hiddenRunIds.length > 0) {
    const placeholders = hiddenRunIds.map(() => '?').join(', ');
    const hiddenRuns = db
      .prepare(
        `SELECT member_id FROM runs
         WHERE case_id = ? AND id IN (${placeholders})`,
      )
      .all(caseId, ...hiddenRunIds) as Array<{ member_id: string }>;
    for (const r of hiddenRuns) {
      if (typeof r.member_id === 'string' && r.member_id.length > 0) {
        protectedMembers.add(r.member_id);
      }
    }
  }

  return protectedMembers;
}

/**
 * 统一核验显式 sessionKey、已绑定 threadId、pendingThreadId 与 memoryKey 互斥：
 * 1. 同批重复校验（含裸键与 codex-thread:<id> 等价）；
 * 2. 活跃及未释放 Run（released_at IS NULL）冲突校验（同步查 case_id，盲审未公开 Run 抑制跨案关联与键回显）；
 * 3. 跨案保护：其他未闭案或含未释放 unknown 的闭案之持久历史 Run 与成员名册占用校验（透出前统一经盲审可见性核验公开资格）。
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

  const blindVisCache = new Map<string, BlindVisibilityContext>();
  const blindMemberCache = new Map<string, ReadonlySet<string>>();

  const getBlindVis = (targetCaseId: string): BlindVisibilityContext => {
    let ctx = blindVisCache.get(targetCaseId);
    if (!ctx) {
      ctx = buildBlindVisibilityContext(db, targetCaseId);
      blindVisCache.set(targetCaseId, ctx);
    }
    return ctx;
  };

  const isRunBlindHidden = (targetCaseId: string, runId: string): boolean => {
    const vis = getBlindVis(targetCaseId);
    return vis.hiddenRunIds.has(runId);
  };

  const isRosterMemberBlindProtected = (
    targetCaseId: string,
    memberId: string | undefined,
  ): boolean => {
    const vis = getBlindVis(targetCaseId);
    if (!vis.blindReviewPending && !vis.blockingBlind.blocked) {
      return false;
    }
    let protectedSet = blindMemberCache.get(targetCaseId);
    if (!protectedSet) {
      protectedSet = collectBlindProtectedMemberIds(db, targetCaseId, vis);
      blindMemberCache.set(targetCaseId, protectedSet);
    }
    if (typeof memberId === 'string' && memberId.length > 0 && protectedSet.has(memberId)) {
      return true;
    }
    // 兜底：若存在阻断盲审但征询未指定成员名单，保守保护整案名册不外泄
    return protectedSet.size === 0 && vis.blockingBlind.blocked;
  };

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
    // 合并同一请求项在 session_key 与全部候选 threadId 命中的所有冲突行，统一做盲审隐藏与活跃/纯 unknown 分类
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
      if (allConflictRows.some((r) => isRunBlindHidden(r.case_id, r.id))) {
        throwSessionBusy(
          firstSessionKeyHit
            ? '会话资源当前被未公开的盲审运行占用，暂不可复用。'
            : 'Codex 线程资源当前被未公开的盲审运行占用，暂不可复用。',
          {},
        );
      }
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
        if (activeMemRows.some((r) => isRunBlindHidden(r.case_id, r.id))) {
          throwMemoryBusy('记忆资源当前被未公开的盲审运行占用，暂不可复用。', {});
        }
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

    // 3. 跨案及同案异成员保护：Codex 线程/会话键禁止跨案抢占或同案其他成员抢占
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
        // 3a. 成员名册声明保护（同案仅检查异成员；未公开盲审保护下的名册成员抑制关联与敏感键回显）
        const members = parseJsonArray<Record<string, unknown>>(oc.members_json);
        for (const m of members) {
          const mId = typeof m['id'] === 'string' ? m['id'] : undefined;
          if (oc.sameCase && mId === item.memberId) continue;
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
            if (isRosterMemberBlindProtected(oc.id, mId)) {
              throwSessionBusy('会话资源当前被未公开的盲审协作占用，暂不可复用。', {});
            }
            throwSessionBusy(
              oc.sameCase
                ? `session_key 归属同案其他成员名册：${normSessionKey}`
                : `session_key 归属其他活跃/未闭案成员名册：${normSessionKey}`,
              { sessionKey: normSessionKey, conflictingCaseIds: [oc.id] },
            );
          }
          const matchedTid = threadIds.find((tid) => mTids.has(tid));
          if (matchedTid) {
            if (isRosterMemberBlindProtected(oc.id, mId)) {
              throwSessionBusy('Codex 线程资源当前被未公开的盲审协作占用，暂不可复用。', {});
            }
            throwSessionBusy(
              oc.sameCase
                ? `Codex 线程归属同案其他成员名册：${matchedTid}`
                : `Codex 线程归属其他活跃/未闭案成员名册：${matchedTid}`,
              { sessionKey: `${CODEX_THREAD_KEY_PREFIX}${matchedTid}`, threadId: matchedTid, conflictingCaseIds: [oc.id] },
            );
          }
        }

        // 3b. 历史持久 Run（与查询共用历史持久语义，含旧持久 single 误标归一化）
        const otherRuns = db
          .prepare(
            `SELECT id, member_id, adapter, session_key, status, released_at, input_json, binding_json FROM runs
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
          binding_json: string;
        }>;

        for (const r of otherRuns) {
          if (oc.sameCase && r.member_id === item.memberId) continue;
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
            // 历史持久 Run 按命中 Run 本身的盲审隐藏态判定，避免旧失败盲审误遮同成员后续公开线程
            if (isRunBlindHidden(oc.id, r.id)) {
              throwSessionBusy('会话资源当前被未公开的盲审运行占用，暂不可复用。', {});
            }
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
              if (isRunBlindHidden(oc.id, r.id)) {
                throwSessionBusy('Codex 线程资源当前被未公开的盲审运行占用，暂不可复用。', {});
              }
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

/** 从 Case 原始 start 控制帖 payload.intent.members 提取成员显式 sessionKey（按 ID 或等长序号匹配，Codex 裸键规范为 codex-thread:<id>）。 */
export function extractExplicitSessionKeyFromStartPost(
  db: SqliteDatabaseLike,
  caseId: string,
  memberId: string,
  memberIndex: number,
  rosterLength: number,
  adapter?: string,
): string | null {
  const row = db
    .prepare(
      `SELECT payload_json FROM posts
       WHERE case_id = ? AND kind = 'control'
         AND json_extract(payload_json, '$.action') = 'start'
       ORDER BY id ASC LIMIT 1`,
    )
    .get(caseId) as { payload_json: string } | undefined;
  if (!row) return null;
  const payload = parseJsonObject(row.payload_json);
  const intent = payload['intent'];
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return null;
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
  return null;
}
