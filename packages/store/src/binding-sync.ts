// packages/store/src/binding-sync.ts — 单事务运行绑定列同步（pendingThreadId 清理、execution.observed、turn_id 与 codex-thread session_key）

import { ContractError, ERROR_CODES, isEphemeralRun } from '@ovsr/protocol';
import { mergePatchObject, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { normalizeSessionResourceKey } from './session-keys.ts';

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 真实绑定非空 threadId 后自动清除 pendingThreadId（除非本次 patch 显式写入 pendingThreadId）。 */
export function cleanPendingThreadOnRealBind(
  mergedBinding: Record<string, unknown>,
  patch: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const tid = mergedBinding['threadId'];
  if (
    typeof tid === 'string' &&
    tid.trim().length > 0 &&
    !(patch && Object.prototype.hasOwnProperty.call(patch, 'pendingThreadId'))
  ) {
    delete mergedBinding['pendingThreadId'];
  }
  return mergedBinding;
}

export interface SyncRunBindingColumnsInput {
  readonly id: string;
  readonly case_id: string;
  readonly member_id: string;
  readonly adapter: string;
  readonly session_key: string | null;
  readonly turn_id: string | null;
  readonly input_json: string;
  readonly execution_json: string;
}

export interface SyncedRunBindingColumns {
  readonly executionJson: string;
  readonly turnId: string | null;
  readonly sessionKey: string | null;
}

/**
 * 同步 binding_json 中的真相源字段到 runs 一等列（同一 SQLite 事务内）：
 * - binding.observed -> execution_json.observed（确保 model/rerouted 在看板与查询中实时生效）；
 * - binding.turnId -> runs.turn_id（COALESCE 语义，不清空已有 turn_id）；
 * - 非临时 codex-gpt 首次绑定真实 threadId 且 session_key IS NULL -> 派生 codex-thread:<threadId> 并按需校冲突。
 */
export function syncRunBindingColumns(
  db: SqliteDatabaseLike,
  run: SyncRunBindingColumnsInput,
  mergedBinding: Readonly<Record<string, unknown>>,
  options: {
    readonly explicitExecution?: Readonly<Record<string, unknown>>;
    readonly explicitTurnId?: string | null;
    readonly enforceConflictCheck?: boolean;
    readonly skipSessionKeyDerivation?: boolean;
  } = {},
): SyncedRunBindingColumns {
  const bindingObserved =
    mergedBinding['observed'] &&
    typeof mergedBinding['observed'] === 'object' &&
    !Array.isArray(mergedBinding['observed'])
      ? { observed: mergedBinding['observed'] }
      : undefined;
  const mergedExec = mergePatchObject(
    mergePatchObject(parseJsonObject(run.execution_json), bindingObserved),
    options.explicitExecution,
  );

  const effectiveTurnId =
    nonEmptyTrimmed(options.explicitTurnId) ??
    nonEmptyTrimmed(mergedBinding['turnId']) ??
    run.turn_id;

  let effectiveSessionKey = run.session_key;
  if (!effectiveSessionKey && options.skipSessionKeyDerivation !== true && run.adapter === 'codex-gpt') {
    const threadId = nonEmptyTrimmed(mergedBinding['threadId']);
    if (threadId) {
      const parsedInput = parseJsonObject(run.input_json);
      const isEph = isEphemeralRun({
        adapter: run.adapter,
        input: parsedInput as { readonly ephemeral?: boolean | null },
        binding: mergedBinding as {
          readonly ephemeral?: boolean | null;
          readonly sessionMode?: string | null;
        },
      });
      if (!isEph) {
        const derivedKey = normalizeSessionResourceKey(threadId, run.adapter);
        if (derivedKey) {
          if (options.enforceConflictCheck !== false) {
            // 仅拦截未释放的非临时持久占用（或已显式持锁 session_key），放行活跃 ephemeral 轮隔离语义并避免撞裸 UNIQUE 约束
            const activeRows = db
              .prepare(
                `SELECT id, adapter, session_key, input_json, binding_json FROM runs
                 WHERE released_at IS NULL AND id != ?
                   AND (
                     session_key = ?
                     OR session_key = ?
                     OR json_extract(binding_json, '$.threadId') = ?
                     OR json_extract(binding_json, '$.pendingThreadId') = ?
                   )`,
              )
              .all(run.id, derivedKey, threadId, threadId, threadId) as Array<{
              id: string;
              adapter: string;
              session_key: string | null;
              input_json: string;
              binding_json: string;
            }>;
            const activeConflict = activeRows.filter((r) => {
              if (r.session_key === derivedKey || r.session_key === threadId) return true;
              return !isEphemeralRun({
                adapter: r.adapter,
                input: parseJsonObject(r.input_json),
                binding: parseJsonObject(r.binding_json),
              });
            });
            if (activeConflict.length > 0) {
              throw new ContractError(
                ERROR_CODES.BUSY,
                `Codex 线程已被未释放运行占用：${threadId}`,
                {
                  reason: 'session_busy',
                  details: {
                    reason: 'session_busy',
                    sessionKey: derivedKey,
                    threadId,
                    conflictingRunIds: activeConflict.map((r) => r.id),
                  },
                },
              );
            }
          }
          effectiveSessionKey = derivedKey;
        }
      }
    }
  }

  return {
    executionJson: JSON.stringify(mergedExec),
    turnId: effectiveTurnId,
    sessionKey: effectiveSessionKey,
  };
}
