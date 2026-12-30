// packages/store/src/binding-sync.ts — 单事务运行绑定列同步（pendingThreadId 清理、execution.observed、turn_id 与 codex-thread session_key）

import { isEphemeralRun, sanitizeCodexSandboxDetail } from '@ovsr/protocol';
import { mergePatchObject, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { checkSessionAndMemoryConflicts, normalizeSessionResourceKey } from './session-keys.ts';

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 防御性脱敏 observed 中的 sandbox / sandboxDetail：
 * 严禁把原始对象态 sandbox 或 writableRoots 路径数组落盘至 binding_json / execution_json。
 */
export function sanitizeObservedSandboxForStorage(
  observed: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...observed };
  if (
    next['sandbox'] !== null &&
    typeof next['sandbox'] === 'object' &&
    !Array.isArray(next['sandbox'])
  ) {
    const detail = sanitizeCodexSandboxDetail(next['sandbox']);
    if (detail) {
      next['sandbox'] = detail.rawType;
      if (next['sandboxDetail'] === undefined) {
        next['sandboxDetail'] = detail;
      }
    } else {
      delete next['sandbox'];
    }
  }
  if (
    next['sandboxDetail'] !== null &&
    typeof next['sandboxDetail'] === 'object' &&
    !Array.isArray(next['sandboxDetail'])
  ) {
    const detail = sanitizeCodexSandboxDetail(next['sandboxDetail']);
    if (detail) {
      next['sandboxDetail'] = detail;
    } else {
      delete next['sandboxDetail'];
    }
  }
  delete next['writableRoots'];
  delete next['writable_roots'];
  return next;
}

/** 真实绑定非空 threadId 后自动清除 pendingThreadId（除非本次 patch 显式写入 pendingThreadId），并同步脱敏 observed.sandbox 防止路径泄漏。 */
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
  if (
    mergedBinding['observed'] &&
    typeof mergedBinding['observed'] === 'object' &&
    !Array.isArray(mergedBinding['observed'])
  ) {
    mergedBinding['observed'] = sanitizeObservedSandboxForStorage(
      mergedBinding['observed'] as Readonly<Record<string, unknown>>,
    );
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
  readonly binding_json: string;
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
 * - 非临时 codex-gpt 首次绑定真实 threadId（含已持显式 session_key 但新写入真实 threadId）-> 统一委托 checkSessionAndMemoryConflicts 校验冲突（受未闭案持久线程约束），并在 session_key IS NULL 时派生 codex-thread:<threadId>。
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
      ? {
          observed: sanitizeObservedSandboxForStorage(
            mergedBinding['observed'] as Readonly<Record<string, unknown>>,
          ),
        }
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
  if (options.skipSessionKeyDerivation !== true && run.adapter === 'codex-gpt') {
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
        const previousThreadId = nonEmptyTrimmed(parseJsonObject(run.binding_json)['threadId']);
        const needsDerivation = !effectiveSessionKey && Boolean(derivedKey);
        const isNewThreadBind = previousThreadId !== threadId;
        const runWorkerInstanceId = nonEmptyTrimmed(mergedExec['workerInstanceId']);
        if (options.enforceConflictCheck !== false && (needsDerivation || isNewThreadBind)) {
          // 统一委托权威冲突检查：自定义 session_key 场景同样按 derivedKey + pendingThreadId 双键查重，但落库保留原显式键不覆写
          checkSessionAndMemoryConflicts(
            db,
            [
              {
                adapter: run.adapter,
                memberId: run.member_id,
                ...(runWorkerInstanceId ? { workerInstanceId: runWorkerInstanceId } : {}),
                sessionKey: derivedKey,
                pendingThreadId: threadId,
              },
            ],
            { currentCaseId: run.case_id, excludeRunId: run.id },
          );
        }
        if (needsDerivation && derivedKey) {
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
