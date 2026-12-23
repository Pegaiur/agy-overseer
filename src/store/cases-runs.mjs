// v4 Cases Runs 子域：排他键校验、预算与 return_holds、广播显式布尔绑定、Run 预留/事件/结算（零静态 node:sqlite）。
import { resolveCodexEphemeralPolicy } from '../shared/case.mjs';
import { ContractError, ERROR_CODES, extractTextPreview, isEphemeralRun } from '../shared/contract.mjs';
import { canMemberConsumeCaseThreadId } from '../shared/protocol.mjs';
import {
  detectUnverifiedStop,
  isEquivalentSessionKey,
  isPlainObject,
  isTerminalRunStatus,
  normalizeCodexThreadKey,
  pickNonEmptyString,
} from '../shared/primitives.mjs';
import { parseExecutionSnapshot } from '../shared/workers.mjs';
import { foldPathForCompare } from '../shared/workspace.mjs';
import {
  assertActiveInstanceId,
  isUniqueConstraintError,
  parseStoredJson,
} from './common.mjs';
import { hydrateRunRaw, normalizeLegacySinglePersistentBinding } from './cases-queries.mjs';
import { normalizeWorkspaceMeta } from './cases-workspaces.mjs';

export function normalizeMemberSessionKey(rawKey, adapter = null) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  return adapter === 'codex-gpt' && !trimmed.includes(':')
    ? normalizeCodexThreadKey(trimmed)
    : trimmed;
}

function getSessionKeyEquivalents(sessArg) {
  if (typeof sessArg !== 'string' || !sessArg) return [null, null];
  if (sessArg.startsWith('codex-thread:')) {
    const bare = sessArg.slice('codex-thread:'.length);
    return [sessArg, bare || sessArg];
  }
  if (!sessArg.includes(':')) {
    return [sessArg, `codex-thread:${sessArg}`];
  }
  return [sessArg, sessArg];
}

function extractBareCodexThreadId(sessArg) {
  if (typeof sessArg !== 'string' || !sessArg) return null;
  if (sessArg.startsWith('codex-thread:')) {
    return sessArg.slice('codex-thread:'.length) || null;
  }
  return !sessArg.includes(':') ? sessArg : null;
}

/**
 * 计算尚未绑定 binding.threadId 的非隔离、非临时 codex-gpt Run 的待绑定目标 threadId。
 * 与 session-reuse.mjs、case-dispatch.mjs 共享 shared/case.mjs#resolveCodexEphemeralPolicy 单一真相源。
 */
function resolvePendingCodexTargetThreadId({
  template,
  adapter,
  caseConfig,
  members = null,
  memberId = null,
  runInput,
  binding,
  triggerPost = null,
}) {
  if (adapter !== 'codex-gpt') return null;
  const input = isPlainObject(runInput) ? runInput : {};
  const cfg = isPlainObject(caseConfig) ? caseConfig : {};
  const normalizedBinding = normalizeLegacySinglePersistentBinding(binding, {
    adapter,
    input,
    caseTemplate: template,
    caseConfig: cfg,
  });
  if (
    isPlainObject(normalizedBinding) &&
    (normalizedBinding.ephemeral === true ||
      (normalizedBinding.ephemeral !== false && normalizedBinding.sessionMode === 'ephemeral'))
  ) {
    return null;
  }
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const policy = resolveCodexEphemeralPolicy({
    template,
    caseConfig: cfg,
    adapter,
    runInput: input,
    triggerPost,
  });
  if (policy.isAskReply || policy.isBlindIsolated || policy.isBlindSeed) return null;
  const explicitInputThread = pick(input.threadId);
  if (explicitInputThread) return explicitInputThread;
  if (policy.ephemeral) return null;
  const pendingBindingThread = isPlainObject(normalizedBinding) ? pick(normalizedBinding.pendingThreadId) : null;
  if (pendingBindingThread) return pendingBindingThread;
  if (isPlainObject(normalizedBinding) && pick(normalizedBinding.sessionResetReason)) return null;
  if (
    Array.isArray(members) &&
    members.length > 0 &&
    typeof memberId === 'string' &&
    memberId.trim() &&
    !canMemberConsumeCaseThreadId({ template, members, config: cfg }, memberId)
  ) {
    return null;
  }
  return pick(cfg.threadId);
}

function getActiveBoundCodexThreadId(hit) {
  if (!hit?.binding_json) return null;
  const rawBinding = parseStoredJson(hit.binding_json, 'runs.binding_json');
  if (!isPlainObject(rawBinding)) return null;
  const input = hit.input_json ? parseStoredJson(hit.input_json, 'runs.input_json') : null;
  const caseConfig = hit.case_config_json ? parseStoredJson(hit.case_config_json, 'cases.config_json') : null;
  const adapter = hit.run_adapter ?? hit.adapter ?? 'codex-gpt';
  const binding = normalizeLegacySinglePersistentBinding(rawBinding, {
    adapter,
    input,
    caseTemplate: hit.case_template ?? null,
    caseConfig,
  });
  if (isEphemeralRun({ adapter, input, binding })) return null;
  return typeof binding.threadId === 'string' && binding.threadId.trim() ? binding.threadId.trim() : null;
}

/**
 * 浅合并补丁对象：允许显式 null 清空字段与覆写已有非空字段，仅跳过 undefined。
 */
function mergePatchSkippingUndefined(base, patch) {
  const next = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return next;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    next[key] = value;
  }
  return next;
}

/**
 * 统一合并运行绑定与 observed 观测字段（单一真相源，供 started/bound/settleRunInTx 共享）。
 * - 支持显式 null（如模型重路由清除旧 reasoningEffort/effort）与覆写已有非空值；
 * - 绑定到有效 threadId 后自动清理 pendingThreadId；
 * - 自动将 bindingPatch.observed 与独立 observedPatch 同步合并至 execution.observed。
 */
function mergeBindingAndObserved({ binding, execution, bindingPatch = null, observedPatch = null }) {
  let nextBinding = isPlainObject(binding) ? { ...binding } : {};
  let nextExecution = isPlainObject(execution) ? { ...execution } : {};

  if (isPlainObject(bindingPatch)) {
    const prevObserved = isPlainObject(nextBinding.observed) ? nextBinding.observed : null;
    nextBinding = mergePatchSkippingUndefined(nextBinding, bindingPatch);
    if (isPlainObject(bindingPatch.observed)) {
      nextBinding.observed = mergePatchSkippingUndefined(prevObserved, bindingPatch.observed);
    }
    if (typeof nextBinding.threadId === 'string' && nextBinding.threadId.trim()) {
      delete nextBinding.pendingThreadId;
    }
    if (
      typeof nextBinding.resumedFromRunId === 'string' &&
      nextBinding.resumedFromRunId.trim() &&
      !(typeof bindingPatch.sessionResetReason === 'string' && bindingPatch.sessionResetReason.trim())
    ) {
      delete nextBinding.sessionResetReason;
    }
  }

  let mergedExecObserved = isPlainObject(nextExecution.observed) ? nextExecution.observed : null;
  let observedChanged = false;
  if (isPlainObject(bindingPatch?.observed)) {
    mergedExecObserved = mergePatchSkippingUndefined(mergedExecObserved, bindingPatch.observed);
    observedChanged = true;
  }
  if (isPlainObject(observedPatch)) {
    mergedExecObserved = mergePatchSkippingUndefined(mergedExecObserved, observedPatch);
    observedChanged = true;
  }
  if (observedChanged) {
    nextExecution = { ...nextExecution, observed: mergedExecObserved };
  }

  return { binding: nextBinding, execution: nextExecution };
}

function extractExclusiveKeysFromEvent(
  event,
  adapter = null,
  persistedBinding = null,
  { runInput = null, ephemeral = undefined } = {},
) {
  const eventBinding = isPlainObject(event?.binding) ? event.binding : {};
  const mergedBinding = mergePatchSkippingUndefined(persistedBinding, eventBinding);
  const isEphemeral =
    typeof ephemeral === 'boolean'
      ? ephemeral
      : isEphemeralRun({ adapter, input: runInput, binding: mergedBinding });
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const rawSess = pick(event?.sessionKey) ?? pick(eventBinding.sessionKey);
  const rawThreadId = isEphemeral ? null : pick(eventBinding.threadId);
  const rawOtherSess = pick(eventBinding.acpSessionId) ?? pick(eventBinding.sessionId);
  let sessionKey = null;
  let sessionKeySource = null;
  if (rawSess) {
    sessionKey = normalizeMemberSessionKey(rawSess, adapter);
    sessionKeySource = 'explicit';
  } else if (rawThreadId) {
    sessionKey = normalizeCodexThreadKey(rawThreadId);
    sessionKeySource = 'derived';
  } else if (rawOtherSess) {
    sessionKey = rawOtherSess;
    sessionKeySource = 'derived';
  }
  const boundThreadKey = rawThreadId ? normalizeCodexThreadKey(rawThreadId) : null;
  const rawMemoryKey = pick(event?.memoryKey) ?? pick(eventBinding.memoryKey);
  const rawHermesHome = pick(eventBinding.hermesHome);
  const memoryKey =
    rawMemoryKey ??
    (rawHermesHome ? `hermes-home:${foldPathForCompare(rawHermesHome)}` : null);
  return { sessionKey, sessionKeySource, boundThreadKey, memoryKey };
}

export function defaultAdapterForMember(member) {
  if (member.adapter) return member.adapter;
  if (member.workerId === 'gpt-expert') return 'codex-gpt';
  return 'agy-acp';
}

function buildExecutionPayload(member, adapter, snapshot) {
  if (snapshot !== undefined && snapshot !== null) {
    const parsed = parseExecutionSnapshot(snapshot);
    if (!parsed) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'executionSnapshot 校验失败。');
    }
    return parsed;
  }
  return {
    snapshotVersion: 1,
    workerId: member.workerId,
    label: member.alias || member.workerId,
    registryRevision: 0,
    adapter,
    role: adapter === 'codex-gpt' ? 'gpt' : adapter === 'hermes-acp' ? 'hermes' : 'acp',
    model: null,
    thoughtLevel: null,
    ...(member.memoryScope ? { memoryScope: member.memoryScope } : {}),
    ...(member.inlinePeer ? { inlinePeer: true } : {}),
  };
}

/**
 * 将 reserve 指令中的显式布尔广播绑定字段解析为真实的整数 broadcastPostId，并剥离绑定控制键。
 * 已彻底移除 '$broadcast' 字符串哨兵。
 */
export function resolveBroadcastBindingsInReserve(reserve, bcId) {
  if (!isPlainObject(reserve)) {
    return { triggerPostId: null, triggerPost: null, runs: [] };
  }
  const hasBcId = Number.isSafeInteger(bcId) && bcId >= 1;
  const resolvedTriggerPostId = reserve.useBroadcastPostId === true && hasBcId
    ? bcId
    : (reserve.triggerPostId ?? null);

  let resolvedTriggerPost = reserve.triggerPost ?? null;
  if (isPlainObject(resolvedTriggerPost)) {
    const {
      bindRefPostIdToBroadcast = false,
      bindGatherPostIdToBroadcast = false,
      bindTurnContextBroadcastToBroadcast = false,
      ...restTp
    } = resolvedTriggerPost;
    const tpPayload = isPlainObject(restTp.payload) ? { ...restTp.payload } : {};
    if (hasBcId && bindGatherPostIdToBroadcast === true) {
      tpPayload.gatherPostId = bcId;
    }
    if (hasBcId && bindTurnContextBroadcastToBroadcast === true && isPlainObject(tpPayload.turnContext)) {
      tpPayload.turnContext = { ...tpPayload.turnContext, broadcastPostId: bcId };
    }
    resolvedTriggerPost = {
      ...restTp,
      refPostId: hasBcId && bindRefPostIdToBroadcast === true ? bcId : (restTp.refPostId ?? null),
      payload: tpPayload,
    };
  }

  const resolvedRuns = (reserve.runs ?? []).map((spec) => {
    if (!isPlainObject(spec)) return spec;
    const {
      bindGatherPostIdToBroadcast = false,
      bindTurnContextBroadcastToBroadcast = false,
      ...restSpec
    } = spec;
    if (!isPlainObject(restSpec.input) || (!bindGatherPostIdToBroadcast && !bindTurnContextBroadcastToBroadcast)) {
      return restSpec;
    }
    const nextInput = { ...restSpec.input };
    if (hasBcId && bindGatherPostIdToBroadcast === true) {
      nextInput.gatherPostId = bcId;
    }
    if (hasBcId && bindTurnContextBroadcastToBroadcast === true && isPlainObject(nextInput.turnContext)) {
      nextInput.turnContext = { ...nextInput.turnContext, broadcastPostId: bcId };
    }
    return { ...restSpec, input: nextInput };
  });

  return {
    triggerPostId: resolvedTriggerPostId,
    triggerPost: resolvedTriggerPost,
    runs: resolvedRuns,
  };
}

/**
 * 装配 Cases Runs 子域（全部静态 SQL 在初始化期预编译）。
 */
export function createCasesRunsDomain(ctx, postsDomain, workspacesDomain) {
  const { db } = ctx;

  const stmtCaseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const stmtRunById = db.prepare(
    `SELECT r.*,
            c.template AS case_template,
            c.config_json AS case_config_json
     FROM runs r
     JOIN cases c ON c.id = r.case_id
     WHERE r.id = ?`,
  );
  const stmtPostById = db.prepare('SELECT id, kind, payload_json FROM posts WHERE id = ?');
  const stmtActiveRunsByKey = db.prepare(
    `SELECT r.id, r.case_id, r.member_id, r.status, r.session_key, r.memory_key, r.binding_json,
            r.input_json, c.template AS case_template, c.config_json AS case_config_json,
            c.members_json AS case_members_json, r.adapter AS run_adapter,
            tp.kind AS trigger_post_kind, tp.payload_json AS trigger_post_payload_json
     FROM runs r
     JOIN cases c ON c.id = r.case_id
     LEFT JOIN posts tp ON tp.id = r.trigger_post_id
     WHERE r.released_at IS NULL
       AND (
         r.session_key IN (?, ?)
         OR r.memory_key = ?
         OR (
           ? IS NOT NULL
           AND (
             (
               json_extract(r.binding_json, '$.threadId') = ?
               AND COALESCE(json_extract(r.binding_json, '$.ephemeral'), 0) <> 1
             )
             OR (
               r.adapter = 'codex-gpt'
               AND json_extract(r.binding_json, '$.threadId') IS NULL
               AND COALESCE(json_extract(r.binding_json, '$.ephemeral'), 0) <> 1
               AND (
                 json_extract(r.input_json, '$.threadId') = ?
                 OR json_extract(r.binding_json, '$.pendingThreadId') = ?
                 OR json_extract(c.config_json, '$.threadId') = ?
               )
             )
           )
         )
       )`,
  );
  const stmtOpenCaseRunsByKey = db.prepare(
    `SELECT r.id, r.case_id, r.session_key, r.memory_key, r.binding_json,
            r.adapter AS run_adapter, r.input_json, c.template AS case_template, c.config_json AS case_config_json
     FROM runs r
     JOIN cases c ON c.id = r.case_id
     WHERE c.state <> 'closed'
       AND c.id <> ?
       AND (
         r.session_key IN (?, ?)
         OR r.memory_key = ?
         OR (
           ? IS NOT NULL
           AND json_extract(r.binding_json, '$.threadId') = ?
           AND COALESCE(json_extract(r.binding_json, '$.ephemeral'), 0) <> 1
         )
       )`,
  );
  const stmtOpenCasesOther = db.prepare(
    "SELECT id, state, members_json FROM cases WHERE state <> 'closed' AND id <> ?",
  );
  const stmtInsertRun = db.prepare(
    `INSERT INTO runs (
      id, case_id, segment, trigger_post_id, member_id, workspace_id,
      adapter, purpose, access, instance_id, input_json, execution_json,
      binding_json, session_key, memory_key, turn_id, status, reason,
      send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'starting', NULL, 'none', NULL, NULL, ?, NULL, ?, NULL, NULL)`,
  );
  const stmtUpdateCaseMembers = db.prepare(
    'UPDATE cases SET members_json = ?, updated_at = ? WHERE id = ?',
  );
  const stmtUpdateCaseBudget = db.prepare(
    'UPDATE cases SET remaining_runs = ?, return_holds_json = ?, updated_at = ? WHERE id = ?',
  );
  const stmtUpdateCaseBudgetAndMembers = db.prepare(
    'UPDATE cases SET remaining_runs = ?, return_holds_json = ?, members_json = ?, updated_at = ? WHERE id = ?',
  );
  const stmtUpdateCaseCurrentV = db.prepare(
    'UPDATE cases SET current_v = ?, updated_at = ? WHERE id = ?',
  );
  const stmtApplyRunEvent = db.prepare(
    `UPDATE runs
     SET status = ?,
         send_state = ?,
         activity_text = ?,
         turn_id = ?,
         session_key = ?,
         memory_key = ?,
         binding_json = ?,
         execution_json = ?,
         started_at = ?,
         updated_at = ?
     WHERE id = ?`,
  );
  const stmtSettleRun = db.prepare(
    `UPDATE runs
     SET status = ?,
         reason = ?,
         activity_text = COALESCE(?, activity_text),
         turn_id = ?,
         session_key = ?,
         memory_key = ?,
         binding_json = ?,
         execution_json = ?,
         result_json = COALESCE(?, result_json),
         updated_at = ?,
         ended_at = COALESCE(ended_at, ?),
         released_at = COALESCE(released_at, ?)
     WHERE id = ?`,
  );
  const stmtUpdateRunResult = db.prepare(
    'UPDATE runs SET result_json = ?, updated_at = ? WHERE id = ?',
  );

  function resolveInstanceId(explicit) {
    const id = typeof explicit === 'string' && explicit.trim()
      ? explicit.trim()
      : ctx.getActiveInstanceId();
    if (!id) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '缺少有效的 instanceId。');
    }
    return id;
  }

  /**
   * 事务内统一预算与返航预留退回（refundBudget 与 settleRun 共用单一真相源）。
   */
  function refundBudgetInTx({
    caseRow,
    amount = 0,
    holdPostId = null,
    refundHold = true,
    restoreHoldPostId = null,
    ts,
  }) {
    const returnHolds = parseStoredJson(caseRow.return_holds_json, 'cases.return_holds_json');
    let addBack = Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
    if (holdPostId !== null && holdPostId !== undefined) {
      const key = String(holdPostId);
      const held = Number(returnHolds[key] || 0);
      if (held > 0) {
        delete returnHolds[key];
        if (refundHold) addBack += held;
      }
    }
    if (restoreHoldPostId !== null && restoreHoldPostId !== undefined) {
      const restoreKey = String(restoreHoldPostId);
      returnHolds[restoreKey] = Number(returnHolds[restoreKey] || 0) + 1;
    }
    const remainingRuns = caseRow.remaining_runs + addBack;
    stmtUpdateCaseBudget.run(remainingRuns, JSON.stringify(returnHolds), ts, caseRow.id);
    return { caseId: caseRow.id, remainingRuns, returnHolds, refunded: addBack };
  }

  function syncMemberKeysInTx(caseId, memberId, { sessionKey = null, memoryKey = null }, ts) {
    const cleanSess = typeof sessionKey === 'string' && sessionKey.trim() ? sessionKey.trim() : null;
    const cleanMem = typeof memoryKey === 'string' && memoryKey.trim() ? memoryKey.trim() : null;
    if (!cleanSess && !cleanMem) return;
    const caseRow = stmtCaseById.get(caseId);
    if (!caseRow) return;
    const members = parseStoredJson(caseRow.members_json, 'cases.members_json');
    if (!Array.isArray(members)) return;
    let changed = false;
    const nextMembers = members.map((m) => {
      if (!m || m.id !== memberId) return m;
      const copy = { ...m };
      if (cleanSess && copy.sessionKey !== cleanSess) {
        copy.sessionKey = cleanSess;
        changed = true;
      }
      if (cleanMem && copy.memoryKey !== cleanMem) {
        copy.memoryKey = cleanMem;
        changed = true;
      }
      return copy;
    });
    if (changed) {
      stmtUpdateCaseMembers.run(JSON.stringify(nextMembers), ts, caseId);
    }
  }

  /**
   * 从绑定/事件提取排他资源键、校验互斥冲突并同步成员名册（started / bound / reserve_keys / 结算共用）。
   */
  function applyExclusiveKeysInTx({
    runRow,
    event,
    binding,
    sessionKey,
    memoryKey,
    ts,
    checkPendingThread = false,
  }) {
    const runInput = runRow.input_json ? parseStoredJson(runRow.input_json, 'runs.input_json') : null;
    const caseConfig = runRow.case_config_json ? parseStoredJson(runRow.case_config_json, 'cases.config_json') : null;
    const mergedBinding = isPlainObject(event?.binding)
      ? mergePatchSkippingUndefined(binding, event.binding)
      : (isPlainObject(binding) ? binding : {});
    const effectiveBinding = normalizeLegacySinglePersistentBinding(mergedBinding, {
      adapter: runRow.adapter,
      input: runInput,
      caseTemplate: runRow.case_template ?? null,
      caseConfig,
    });
    const ephemeral = isEphemeralRun({
      adapter: runRow.adapter,
      input: runInput,
      binding: effectiveBinding,
    });
    const extracted = extractExclusiveKeysFromEvent(event, runRow.adapter, effectiveBinding, {
      runInput,
      ephemeral,
    });
    let nextSessionKey = sessionKey;
    if (extracted.sessionKey) {
      if (!sessionKey) {
        nextSessionKey = extracted.sessionKey;
      } else if (isEquivalentSessionKey(extracted.sessionKey, sessionKey)) {
        nextSessionKey = extracted.sessionKey.startsWith('codex-thread:')
          ? extracted.sessionKey
          : sessionKey;
      } else if (extracted.sessionKeySource === 'explicit') {
        // 仅显式 sessionKey 可覆写已预占的非等价键；派生键（threadId/acpSessionId/sessionId）禁止覆写
        nextSessionKey = extracted.sessionKey;
      }
    }
    const nextMemoryKey = extracted.memoryKey ?? memoryKey;
    const extraBoundThreadKey =
      extracted.boundThreadKey && !isEquivalentSessionKey(extracted.boundThreadKey, nextSessionKey)
        ? extracted.boundThreadKey
        : null;
    const rawPendingThreadId =
      checkPendingThread &&
      runRow.adapter === 'codex-gpt' &&
      !extracted.boundThreadKey &&
      !ephemeral &&
      typeof effectiveBinding.pendingThreadId === 'string' &&
      effectiveBinding.pendingThreadId.trim()
        ? effectiveBinding.pendingThreadId.trim()
        : null;
    const pendingThreadKey = rawPendingThreadId ? normalizeCodexThreadKey(rawPendingThreadId) : null;
    const extraPendingThreadKey =
      pendingThreadKey && !isEquivalentSessionKey(pendingThreadKey, nextSessionKey)
        ? pendingThreadKey
        : null;
    if (nextSessionKey !== sessionKey || nextMemoryKey !== memoryKey || extraBoundThreadKey || extraPendingThreadKey) {
      checkExclusiveKeysInTx({
        caseId: runRow.case_id,
        excludeRunId: runRow.id,
        sessionKey: nextSessionKey !== sessionKey ? nextSessionKey : null,
        memoryKey: nextMemoryKey !== memoryKey ? nextMemoryKey : null,
      });
      if (extraBoundThreadKey || extraPendingThreadKey) {
        // 保留非等价预占键的同时，仍须校验实际绑定或待续的非临时线程未在其他活跃 Run/未闭委托中占位
        checkExclusiveKeysInTx({
          caseId: runRow.case_id,
          excludeRunId: runRow.id,
          sessionKey: extraBoundThreadKey || extraPendingThreadKey,
        });
      }
    }
    syncMemberKeysInTx(runRow.case_id, runRow.member_id, { sessionKey: nextSessionKey, memoryKey: nextMemoryKey }, ts);
    return { sessionKey: nextSessionKey, memoryKey: nextMemoryKey };
  }

  function checkExclusiveKeysInTx({ caseId, excludeRunId = null, sessionKey = null, memoryKey = null }) {
    if (!sessionKey && !memoryKey) return;
    const sessArg = sessionKey ?? null;
    const memArg = memoryKey ?? null;
    const [sessKeyA, sessKeyB] = getSessionKeyEquivalents(sessArg);
    const boundThreadId = extractBareCodexThreadId(sessArg);

    const runHits = stmtActiveRunsByKey.all(
      sessKeyA,
      sessKeyB,
      memArg,
      boundThreadId,
      boundThreadId,
      boundThreadId,
      boundThreadId,
      boundThreadId,
    );
    for (const hit of runHits) {
      if (excludeRunId && hit.id === excludeRunId) continue;
      if (sessArg && isEquivalentSessionKey(hit.session_key, sessArg)) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `session_key=${sessArg} 仍被未释放 Run（${hit.id}）占用。`,
          { reason: 'session_key_busy', conflictingRunIds: [hit.id] },
        );
      }
      if (boundThreadId && getActiveBoundCodexThreadId(hit) === boundThreadId) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `session_key=${sessArg} 对应线程（${boundThreadId}）仍被未释放 Run（${hit.id}）占用。`,
          { reason: 'session_key_busy', conflictingRunIds: [hit.id] },
        );
      }
      if (
        boundThreadId &&
        hit.run_adapter === 'codex-gpt' &&
        !getActiveBoundCodexThreadId(hit)
      ) {
        const hitBinding = hit.binding_json ? parseStoredJson(hit.binding_json, 'runs.binding_json') : null;
        if (!pickNonEmptyString(hitBinding?.threadId)) {
          const hitInput = hit.input_json ? parseStoredJson(hit.input_json, 'runs.input_json') : null;
          const hitCfg = hit.case_config_json ? parseStoredJson(hit.case_config_json, 'cases.config_json') : null;
          const hitTriggerPost =
            hit.trigger_post_kind || hit.trigger_post_payload_json
              ? {
                  kind: hit.trigger_post_kind ?? null,
                  payload: hit.trigger_post_payload_json
                    ? parseStoredJson(hit.trigger_post_payload_json, 'posts.payload_json')
                    : {},
                }
              : null;
          const hitMembers = hit.case_members_json
            ? parseStoredJson(hit.case_members_json, 'cases.members_json')
            : null;
          const pendingTid = resolvePendingCodexTargetThreadId({
            template: hit.case_template,
            adapter: hit.run_adapter,
            caseConfig: hitCfg,
            members: hitMembers,
            memberId: hit.member_id,
            runInput: hitInput,
            binding: hitBinding,
            triggerPost: hitTriggerPost,
          });
          if (pendingTid === boundThreadId) {
            throw new ContractError(
              ERROR_CODES.BUSY,
              `session_key=${sessArg} 对应待绑定线程（${boundThreadId}）仍被未释放 Run（${hit.id}）占用。`,
              { reason: 'session_key_busy', conflictingRunIds: [hit.id] },
            );
          }
        }
      }
      if (memArg && hit.memory_key === memArg) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `memory_key=${memArg} 仍被未释放 Run（${hit.id}）占用。`,
          { reason: 'memory_key_busy', conflictingRunIds: [hit.id] },
        );
      }
    }

    const openRunHits = stmtOpenCaseRunsByKey.all(caseId, sessKeyA, sessKeyB, memArg, boundThreadId, boundThreadId);
    for (const hit of openRunHits) {
      if (excludeRunId && hit.id === excludeRunId) continue;
      if (sessArg && isEquivalentSessionKey(hit.session_key, sessArg)) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `session_key=${sessArg} 仍被未关闭委托（${hit.case_id}）的历史 Run（${hit.id}）占用。`,
          { reason: 'session_key_busy', conflictingCaseId: hit.case_id, conflictingRunIds: [hit.id] },
        );
      }
      if (boundThreadId && getActiveBoundCodexThreadId(hit) === boundThreadId) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `session_key=${sessArg} 对应线程（${boundThreadId}）仍被未关闭委托（${hit.case_id}）的历史 Run（${hit.id}）占用。`,
          { reason: 'session_key_busy', conflictingCaseId: hit.case_id, conflictingRunIds: [hit.id] },
        );
      }
      if (memArg && hit.memory_key === memArg) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `memory_key=${memArg} 仍被未关闭委托（${hit.case_id}）的历史 Run（${hit.id}）占用。`,
          { reason: 'memory_key_busy', conflictingCaseId: hit.case_id, conflictingRunIds: [hit.id] },
        );
      }
    }

    const otherOpenCases = stmtOpenCasesOther.all(caseId);
    for (const c of otherOpenCases) {
      const members = parseStoredJson(c.members_json, 'cases.members_json');
      if (!Array.isArray(members)) continue;
      for (const m of members) {
        if (sessArg && isEquivalentSessionKey(m?.sessionKey, sessArg)) {
          throw new ContractError(
            ERROR_CODES.BUSY,
            `session_key=${sessArg} 仍被未关闭委托（${c.id}, state=${c.state}）占用。`,
            { reason: 'session_key_busy', conflictingCaseId: c.id },
          );
        }
        if (memArg && m?.memoryKey === memArg) {
          throw new ContractError(
            ERROR_CODES.BUSY,
            `memory_key=${memArg} 仍被未关闭委托（${c.id}, state=${c.state}）占用。`,
            { reason: 'memory_key_busy', conflictingCaseId: c.id },
          );
        }
      }
    }
  }

  function reserveAndInsertRunsInTx({
    caseRow,
    segment,
    triggerPostId,
    triggerPost = null,
    runSpecs,
    instanceId,
    ts,
    returnHoldForPostId = null,
    returnHoldCount = 0,
    useReturnHoldPostId = null,
  }) {
    if (!Array.isArray(runSpecs) || runSpecs.length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reserveRuns 至少需要 1 个 Run 描述。');
    }
    const members = parseStoredJson(caseRow.members_json, 'cases.members_json');
    const memberList = Array.isArray(members) ? members.map((m) => (m ? { ...m } : m)) : [];
    const memberById = new Map(memberList.filter(Boolean).map((m) => [m.id, m]));
    let membersDirty = false;
    const returnHolds = parseStoredJson(caseRow.return_holds_json, 'cases.return_holds_json');
    let nextRemaining = caseRow.remaining_runs;

    if (useReturnHoldPostId !== null && useReturnHoldPostId !== undefined) {
      const holdKey = String(useReturnHoldPostId);
      const held = Number(returnHolds[holdKey] || 0);
      if (held < runSpecs.length) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `return_holds[${holdKey}] 预留返航额度不足（持有 ${held}，需要 ${runSpecs.length}）。`,
          { reason: 'return_hold_insufficient', held, needed: runSpecs.length },
        );
      }
      const left = held - runSpecs.length;
      if (left === 0) delete returnHolds[holdKey];
      else returnHolds[holdKey] = left;
    } else {
      const holdAdd = returnHoldForPostId !== null && returnHoldForPostId !== undefined ? Math.max(0, returnHoldCount) : 0;
      const needed = runSpecs.length + holdAdd;
      if (nextRemaining < needed) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `委托 ${caseRow.id} 运行预算不足（剩余 ${nextRemaining}，需要 ${needed}）。`,
          { reason: 'budget_exhausted', remainingRuns: nextRemaining, needed },
        );
      }
      nextRemaining -= needed;
      if (holdAdd > 0) {
        const holdKey = String(returnHoldForPostId);
        returnHolds[holdKey] = Number(returnHolds[holdKey] || 0) + holdAdd;
      }
    }

    const batchSessionKeys = new Set();
    const batchMemoryKeys = new Set();
    const batchWriteWorkspaceKeys = new Set();
    const createdRuns = [];
    const caseConfig = parseStoredJson(caseRow.config_json, 'cases.config_json');
    let resolvedTriggerPost = isPlainObject(triggerPost) ? triggerPost : null;
    if (!resolvedTriggerPost && triggerPostId !== null && triggerPostId !== undefined) {
      const tpRow = stmtPostById.get(triggerPostId);
      if (tpRow) {
        resolvedTriggerPost = {
          id: tpRow.id,
          kind: tpRow.kind,
          payload: tpRow.payload_json ? parseStoredJson(tpRow.payload_json, 'posts.payload_json') : {},
        };
      }
    }
    const caseWs = isPlainObject(caseConfig.workspace) ? caseConfig.workspace : null;
    const fallbackCaseWs =
      caseWs &&
      (caseWs.mode === 'direct' || !caseWs.mode) &&
      (caseWs.checkoutRoot || caseWs.checkoutKey)
        ? caseWs
        : null;

    for (const spec of runSpecs) {
      const member = memberById.get(spec.memberId);
      if (!member) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${spec.memberId} 不在委托 ${caseRow.id} 名册中。`);
      }
      const purpose = spec.purpose ?? member.purpose ?? 'research';
      const access = spec.access ?? member.access ?? (purpose === 'implement' ? 'write' : 'read');
      const adapter = spec.adapter ?? defaultAdapterForMember(member);
      const rawSessionKey = Object.hasOwn(spec, 'sessionKey') ? (spec.sessionKey ?? null) : (member.sessionKey ?? null);
      const sessionKey = normalizeMemberSessionKey(rawSessionKey, adapter);
      const memoryKey =
        Object.hasOwn(spec, 'memoryKey') && spec.memoryKey !== undefined
          ? (spec.memoryKey ?? null)
          : (member.memoryKey ?? null);
      if (sessionKey) {
        if (batchSessionKeys.has(sessionKey)) {
          throw new ContractError(ERROR_CODES.BUSY, `同批运行存在重复 session_key：${sessionKey}`, { reason: 'session_key_busy' });
        }
        batchSessionKeys.add(sessionKey);
      }
      if (memoryKey) {
        if (batchMemoryKeys.has(memoryKey)) {
          throw new ContractError(ERROR_CODES.BUSY, `同批运行存在重复 memory_key：${memoryKey}`, { reason: 'memory_key_busy' });
        }
        batchMemoryKeys.add(memoryKey);
      }

      checkExclusiveKeysInTx({ caseId: caseRow.id, sessionKey, memoryKey });
      const pendingThreadId = resolvePendingCodexTargetThreadId({
        template: caseRow.template,
        adapter,
        caseConfig,
        members,
        memberId: member.id,
        runInput: spec.input,
        binding: spec.binding,
        triggerPost: resolvedTriggerPost,
      });
      const specTargetThreadKey = pendingThreadId ? normalizeCodexThreadKey(pendingThreadId) : null;
      if (specTargetThreadKey && !isEquivalentSessionKey(specTargetThreadKey, sessionKey)) {
        if (batchSessionKeys.has(specTargetThreadKey)) {
          throw new ContractError(ERROR_CODES.BUSY, `同批运行存在重复目标线程：${specTargetThreadKey}`, { reason: 'session_key_busy' });
        }
        batchSessionKeys.add(specTargetThreadKey);
        checkExclusiveKeysInTx({ caseId: caseRow.id, sessionKey: specTargetThreadKey });
      }
      if (sessionKey && member.sessionKey !== sessionKey) {
        member.sessionKey = sessionKey;
        membersDirty = true;
      }
      if (memoryKey && member.memoryKey !== memoryKey) {
        member.memoryKey = memoryKey;
        membersDirty = true;
      }

      const baseExecPayload = buildExecutionPayload(member, adapter, spec.executionSnapshot ?? spec.execution);
      const execPayload =
        useReturnHoldPostId !== null && useReturnHoldPostId !== undefined
          ? { ...baseExecPayload, returnHoldFundedPostId: useReturnHoldPostId }
          : baseExecPayload;

      let wsRow = null;
      if (spec.workspaceId) {
        wsRow = workspacesDomain.internal.getWorkspaceRowById(spec.workspaceId);
        if (!wsRow) {
          throw new ContractError(ERROR_CODES.NOT_FOUND, `工作树不存在：${spec.workspaceId}`);
        }
      } else if (spec.workspace || (access === 'write' && !spec.deferWorkspaceLock)) {
        const desc = normalizeWorkspaceMeta(
          caseWs?.checkoutRoot ?? caseRow.project_root,
          spec.workspace ?? fallbackCaseWs,
        );
        wsRow = workspacesDomain.internal.ensureWorkspaceRowInTx(desc, ts);
      }

      if (access === 'write' && wsRow) {
        if (batchWriteWorkspaceKeys.has(wsRow.id)) {
          throw new ContractError(ERROR_CODES.BUSY, `同批运行不允许双写同一工作树：${wsRow.checkout_root}`, { reason: 'workspace_busy' });
        }
        batchWriteWorkspaceKeys.add(wsRow.id);
      }

      const codexPolicy =
        adapter === 'codex-gpt'
          ? resolveCodexEphemeralPolicy({
              template: caseRow.template,
              caseConfig,
              adapter,
              runInput: spec.input,
              triggerPost: resolvedTriggerPost,
            })
          : null;
      const effectiveRunInput = isPlainObject(spec.input) ? { ...spec.input } : {};
      // 单一真相源：所有经 resolveCodexEphemeralPolicy 生效的临时轮（含默认临时、显式 true 与强制隔离轮）在落库时即固化 input.ephemeral=true
      if (codexPolicy?.ephemeral === true) {
        effectiveRunInput.ephemeral = true;
      }

      const runId = spec.runId || `run-${ctx.idGenerator()}`;
      try {
        stmtInsertRun.run(
          runId,
          caseRow.id,
          segment,
          triggerPostId,
          member.id,
          wsRow ? wsRow.id : null,
          adapter,
          purpose,
          access,
          instanceId,
          JSON.stringify(effectiveRunInput),
          JSON.stringify(execPayload),
          JSON.stringify(isPlainObject(spec.binding) ? spec.binding : {}),
          sessionKey,
          memoryKey,
          ts,
          ts,
        );
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          const msg = String(err?.message || '');
          if (/session_key/i.test(msg)) {
            throw new ContractError(ERROR_CODES.BUSY, `session_key=${sessionKey} 已被其他活跃运行占用。`, { reason: 'session_key_busy' });
          }
          if (/memory_key/i.test(msg)) {
            throw new ContractError(ERROR_CODES.BUSY, `memory_key=${memoryKey} 已被其他活跃运行占用。`, { reason: 'memory_key_busy' });
          }
          throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `Run 唯一约束冲突：${msg}`);
        }
        throw err;
      }

      if (access === 'write' && wsRow) {
        workspacesDomain.internal.acquireWorkspaceWriteInTx(wsRow.id, caseRow.id, runId, ts);
      }
      createdRuns.push(hydrateRunRaw(stmtRunById.get(runId)));
    }

    if (membersDirty) {
      stmtUpdateCaseBudgetAndMembers.run(
        nextRemaining,
        JSON.stringify(returnHolds),
        JSON.stringify(memberList),
        ts,
        caseRow.id,
      );
    } else {
      stmtUpdateCaseBudget.run(nextRemaining, JSON.stringify(returnHolds), ts, caseRow.id);
    }

    return {
      runs: createdRuns,
      remainingRuns: nextRemaining,
      returnHolds,
    };
  }

  function appendTriggerPostInTx({ caseId, segment, triggerPost, ts }) {
    const postKind = triggerPost.kind;
    if (postKind === 'solicit') {
      return postsDomain.internal.appendSolicitPostInTx({
        caseId,
        segment,
        fromMember: triggerPost.fromMember ?? null,
        toMembers: triggerPost.toMembers ?? [],
        refPostId: triggerPost.refPostId ?? null,
        sourceRunId: triggerPost.sourceRunId ?? null,
        payload: triggerPost.payload ?? {},
        createdAt: triggerPost.createdAt ?? ts,
      });
    }
    const postRes = postsDomain.internal.appendRunPostInTx({
      caseId,
      segment,
      kind: postKind,
      fromMember: triggerPost.fromMember ?? null,
      toMembers: triggerPost.toMembers ?? [],
      refPostId: triggerPost.refPostId ?? null,
      sourceRunId: triggerPost.sourceRunId ?? null,
      payload: triggerPost.payload ?? {},
      createdAt: triggerPost.createdAt ?? ts,
    });
    if (!postRes.created) {
      throw new ContractError(
        ERROR_CODES.REQUEST_CONFLICT,
        `运行 ${triggerPost.sourceRunId ?? ''} 已落账过 ${postKind} 帖（#${postRes.post?.id}），跳过重复执行。`,
        { reason: 'duplicate_action', postId: postRes.post?.id ?? null },
      );
    }
    return postRes.post;
  }

  function appendTriggerPostAndPatchRunsInTx({ caseId, segment, triggerPost, runs = [], ts }) {
    const createdTriggerPost = appendTriggerPostInTx({
      caseId,
      segment,
      triggerPost,
      ts,
    });
    const postIdField = triggerPost.inputPostIdField || null;
    const patchSolicitCtx = createdTriggerPost.kind === 'solicit';
    let effectiveRuns = runs;
    if (postIdField || patchSolicitCtx) {
      effectiveRuns = runs.map((spec) => {
        const baseInput = isPlainObject(spec.input) ? { ...spec.input } : {};
        if (postIdField) {
          baseInput[postIdField] = createdTriggerPost.id;
        }
        if (patchSolicitCtx && isPlainObject(baseInput.turnContext)) {
          baseInput.turnContext = {
            ...baseInput.turnContext,
            solicitPostId: createdTriggerPost.id,
          };
        }
        return { ...spec, input: baseInput };
      });
    }
    return { triggerPost: createdTriggerPost, runs: effectiveRuns };
  }

  function reserveTriggerPostAndRunsInTx({
    caseRow,
    segment,
    triggerPostId = null,
    triggerPost = null,
    runs = [],
    instanceId,
    ts,
    returnHoldForPostId = null,
    returnHoldCount = 0,
    useReturnHoldPostId = null,
  }) {
    const hasTriggerPostId = triggerPostId !== null && triggerPostId !== undefined;
    const hasTriggerPost = triggerPost !== null && triggerPost !== undefined;
    if (hasTriggerPostId === hasTriggerPost) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reserveRuns 必须且仅能指定 triggerPostId 或 triggerPost 其一。');
    }
    if (hasTriggerPost && !isPlainObject(triggerPost)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reserveRuns.triggerPost 必须是 JSON 对象。');
    }
    let createdTriggerPost = null;
    let effectiveTriggerPostId = triggerPostId;
    let effectiveRuns = runs;
    if (hasTriggerPost) {
      const appended = appendTriggerPostAndPatchRunsInTx({
        caseId: caseRow.id,
        segment,
        triggerPost,
        runs,
        ts,
      });
      createdTriggerPost = appended.triggerPost;
      effectiveTriggerPostId = createdTriggerPost.id;
      effectiveRuns = appended.runs;
    }
    const effectiveReturnHoldForPostId =
      returnHoldForPostId !== null && returnHoldForPostId !== undefined
        ? returnHoldForPostId
        : (createdTriggerPost && returnHoldCount > 0 ? createdTriggerPost.id : null);
    const reserved = reserveAndInsertRunsInTx({
      caseRow,
      segment,
      triggerPostId: effectiveTriggerPostId,
      triggerPost: createdTriggerPost,
      runSpecs: effectiveRuns,
      instanceId,
      ts,
      returnHoldForPostId: effectiveReturnHoldForPostId,
      returnHoldCount,
      useReturnHoldPostId,
    });
    if (useReturnHoldPostId !== null && useReturnHoldPostId !== undefined) {
      const askPost = postsDomain.internal.getPostRawById(useReturnHoldPostId);
      if (askPost && askPost.caseId === caseRow.id && askPost.kind === 'ask' && askPost.sourceRunId) {
        clearRunPeerActionFailureInTx(askPost.sourceRunId, ts);
      }
    }
    return createdTriggerPost ? { ...reserved, triggerPost: createdTriggerPost } : reserved;
  }

  function settleRunInTx({
    runId,
    instanceId = null,
    status,
    reason = null,
    result = null,
    bindingPatch = null,
    observedPatch = null,
    stopEvidence = undefined,
    stopVerified = undefined,
    activityText = null,
    releaseWrite = true,
    releaseSession = null,
    refundBudget = false,
    preStartBlocked = false,
    returnHoldPostId = null,
    deliveryPost = null,
    replyPost = null,
    updateCurrentV = undefined,
    requireExplicitValidDelivery = false,
    ts,
  }) {
    if (!isTerminalRunStatus(status)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `settleRun 仅接受终态状态：${String(status)}`);
    }
    assertActiveInstanceId(ctx, instanceId);
    const runRow = stmtRunById.get(runId);
    if (!runRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `运行不存在：${runId}`);
    }
    if (instanceId !== null && instanceId !== runRow.instance_id) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `旧实例回调（actual=${instanceId}, owner=${runRow.instance_id}）被拒绝，未修改状态或释放写占位。`,
      );
    }
    let sanitizedResult = isPlainObject(result) ? { ...result } : result;
    if (stopEvidence !== undefined || stopVerified !== undefined) {
      sanitizedResult = isPlainObject(sanitizedResult) ? { ...sanitizedResult } : {};
      if (stopEvidence !== undefined && sanitizedResult.stopEvidence === undefined) {
        sanitizedResult.stopEvidence = stopEvidence;
      }
      if (stopVerified !== undefined && sanitizedResult.stopVerified === undefined) {
        sanitizedResult.stopVerified = stopVerified;
      }
    }
    const unverifiedStop = detectUnverifiedStop(
      { result: sanitizedResult, stopEvidence, stopVerified },
      status,
      reason,
    );
    const effectiveStatus = unverifiedStop.unverified ? 'unknown' : status;
    const effectiveReason = unverifiedStop.unverified && status !== 'unknown'
      ? unverifiedStop.reason
      : reason;
    if (isPlainObject(sanitizedResult) && Object.hasOwn(sanitizedResult, 'reportText')) {
      if (typeof sanitizedResult.reportText === 'string' && sanitizedResult.reportText.trim()) {
        if (!sanitizedResult.preview) {
          sanitizedResult.preview = extractTextPreview(sanitizedResult.reportText);
        }
        if (!sanitizedResult.reportPreview) {
          sanitizedResult.reportPreview = extractTextPreview(sanitizedResult.reportText, 400);
        }
      }
      delete sanitizedResult.reportText;
    }
    const effectiveResult = unverifiedStop.unverified && status !== 'unknown' && isPlainObject(sanitizedResult)
      ? { ...sanitizedResult, originalStatus: status, ...(reason ? { originalReason: reason } : {}) }
      : sanitizedResult;

    if (isTerminalRunStatus(runRow.status)) {
      if (runRow.status === effectiveStatus) {
        return {
          run: hydrateRunRaw(runRow),
          alreadySettled: true,
          releasedWorkspaceWrite: false,
          currentVUpdated: false,
        };
      }
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `运行 ${runId} 已以 ${runRow.status} 终结，拒绝覆盖为 ${effectiveStatus}。`,
      );
    }

    const isUnknown = effectiveStatus === 'unknown';
    const shouldRefundOrRestore = (refundBudget || preStartBlocked === true) && !isUnknown;
    const currentExecution = runRow.execution_json
      ? parseStoredJson(runRow.execution_json, 'runs.execution_json')
      : {};
    const currentBinding = runRow.binding_json
      ? parseStoredJson(runRow.binding_json, 'runs.binding_json')
      : {};
    const fundedHoldPostId = shouldRefundOrRestore ? (currentExecution?.returnHoldFundedPostId ?? null) : null;
    const restoringFundedHold =
      shouldRefundOrRestore && fundedHoldPostId !== null && fundedHoldPostId !== undefined;
    const persistedResult = restoringFundedHold
      ? { ...(isPlainObject(effectiveResult) ? effectiveResult : {}), returnHoldRestored: true }
      : effectiveResult;

    // 单事务原子合并结算期 bindingPatch / observedPatch（严禁改写 send_state，允许显式 null 与模型重路由覆写）
    const mergedMeta = mergeBindingAndObserved({
      binding: currentBinding,
      execution: currentExecution,
      bindingPatch,
      observedPatch,
    });
    const nextBinding = mergedMeta.binding;
    const nextExecution = mergedMeta.execution;
    let nextTurnId = runRow.turn_id;
    const patchTurnId = isPlainObject(bindingPatch) ? pickNonEmptyString(bindingPatch.turnId) : null;
    if (patchTurnId) nextTurnId = patchTurnId;

    let nextSessionKey = runRow.session_key;
    let nextMemoryKey = runRow.memory_key;
    // 仅非 preStartBlocked 且完成/unknown 终态时同步结算期新派生的排他键（preStartBlocked 严禁抢占或污染成员锁键）
    if (
      preStartBlocked !== true &&
      isPlainObject(bindingPatch) &&
      (effectiveStatus === 'completed' || effectiveStatus === 'unknown')
    ) {
      const syncedKeys = applyExclusiveKeysInTx({
        runRow,
        event: { binding: bindingPatch },
        binding: nextBinding,
        sessionKey: nextSessionKey,
        memoryKey: nextMemoryKey,
        ts,
        checkPendingThread: false,
      });
      nextSessionKey = syncedKeys.sessionKey;
      nextMemoryKey = syncedKeys.memoryKey;
    }

    let releasedWorkspaceWrite = false;
    if (!isUnknown && releaseWrite !== false) {
      releasedWorkspaceWrite = workspacesDomain.internal.releaseWorkspaceWriteByRunInTx(runRow.id, ts) > 0;
      const ownerCase = stmtCaseById.get(runRow.case_id);
      if (ownerCase && ownerCase.state === 'closed') {
        workspacesDomain.internal.releaseWorkspaceOwnerIfIdleInTx(ownerCase.id, ts);
      }
    }
    const shouldReleaseSession = !isUnknown && releaseSession !== false;
    const nextReleasedAt = shouldReleaseSession ? ts : runRow.released_at;

    try {
      stmtSettleRun.run(
        effectiveStatus,
        effectiveReason,
        activityText,
        nextTurnId,
        nextSessionKey,
        nextMemoryKey,
        JSON.stringify(nextBinding),
        JSON.stringify(nextExecution),
        persistedResult !== null ? JSON.stringify(persistedResult) : null,
        ts,
        ts,
        nextReleasedAt,
        runRow.id,
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ContractError(ERROR_CODES.BUSY, `运行结算绑定唯一键冲突：${err.message}`, {
          reason: 'session_key_busy',
        });
      }
      throw err;
    }

    let appendedPost = null;
    let currentVUpdated = false;
    if (replyPost && !isUnknown) {
      appendedPost = postsDomain.internal.appendReplyPostInTx({
        caseId: runRow.case_id,
        segment: runRow.segment,
        fromMember: replyPost.fromMember ?? runRow.member_id,
        refPostId: replyPost.refPostId ?? runRow.trigger_post_id,
        sourceRunId: runRow.id,
        payload: replyPost.payload ?? {},
        createdAt: ts,
      });
    } else if (deliveryPost) {
      const rawPayload = isPlainObject(deliveryPost.payload) ? deliveryPost.payload : {};
      // 与基线一致的优先级：updateCurrentV → deliveryPost.isValidDelivery → deliveryPost.updateCurrentV → payload.isValidDelivery → 入口默认值
      const explicitValid =
        updateCurrentV ??
        deliveryPost.isValidDelivery ??
        deliveryPost.updateCurrentV ??
        rawPayload.isValidDelivery;
      const requestedValid = explicitValid !== undefined ? explicitValid === true : !requireExplicitValidDelivery;
      const isEffectiveValidDelivery = effectiveStatus === 'completed' && requestedValid === true;
      const persistedPayload = isEffectiveValidDelivery
        ? (rawPayload.isValidDelivery === false ? { ...rawPayload, isValidDelivery: true } : rawPayload)
        : { ...rawPayload, isValidDelivery: false };
      appendedPost = postsDomain.internal.appendRunPostInTx({
        caseId: runRow.case_id,
        segment: runRow.segment,
        kind: 'delivery',
        fromMember: deliveryPost.fromMember ?? runRow.member_id,
        toMembers: deliveryPost.toMembers ?? [],
        refPostId: deliveryPost.refPostId ?? null,
        sourceRunId: runRow.id,
        payload: persistedPayload,
        createdAt: ts,
      });
      if (isEffectiveValidDelivery && appendedPost?.created && appendedPost.post?.id) {
        const currentCaseRow = stmtCaseById.get(runRow.case_id);
        if (currentCaseRow && currentCaseRow.state === 'running' && runRow.segment === currentCaseRow.segment) {
          stmtUpdateCaseCurrentV.run(appendedPost.post.id, ts, runRow.case_id);
          currentVUpdated = true;
        }
      }
    }

    if (shouldRefundOrRestore) {
      const caseRow = stmtCaseById.get(runRow.case_id);
      if (restoringFundedHold) {
        refundBudgetInTx({ caseRow, amount: 0, restoreHoldPostId: fundedHoldPostId, ts });
      } else {
        refundBudgetInTx({ caseRow, amount: 1, holdPostId: returnHoldPostId, refundHold: true, ts });
      }
    }

    return {
      run: hydrateRunRaw(stmtRunById.get(runRow.id)),
      alreadySettled: false,
      releasedWorkspaceWrite,
      currentVUpdated,
      ...(appendedPost ? { post: appendedPost.post, postCreated: appendedPost.created } : {}),
    };
  }

  function recordRunPeerActionFailureInTx(runId, failure, ts) {
    if (typeof runId !== 'string' || !runId.trim() || !isPlainObject(failure)) return false;
    const runRow = stmtRunById.get(runId.trim());
    if (!runRow) return false;
    const prev = runRow.result_json ? parseStoredJson(runRow.result_json, 'runs.result_json') : {};
    const next = {
      ...(isPlainObject(prev) ? prev : {}),
      peerActionFailure: {
        action: typeof failure.action === 'string' && failure.action.trim() ? failure.action.trim() : 'peer_action',
        code: typeof failure.code === 'string' && failure.code.trim() ? failure.code.trim() : 'action_rejected',
        reason: typeof failure.reason === 'string' && failure.reason.trim() ? failure.reason.trim() : 'action_rejected',
        exitClass: typeof failure.exitClass === 'string' && failure.exitClass.trim() ? failure.exitClass.trim() : 'needs_ruling',
      },
    };
    stmtUpdateRunResult.run(JSON.stringify(next), ts, runRow.id);
    return true;
  }

  function clearRunPeerActionFailureInTx(runId, ts) {
    if (typeof runId !== 'string' || !runId.trim()) return false;
    const runRow = stmtRunById.get(runId.trim());
    if (!runRow || !runRow.result_json) return false;
    const prev = parseStoredJson(runRow.result_json, 'runs.result_json');
    if (!isPlainObject(prev) || !Object.hasOwn(prev, 'peerActionFailure')) return false;
    const next = { ...prev };
    delete next.peerActionFailure;
    stmtUpdateRunResult.run(JSON.stringify(next), ts, runRow.id);
    return true;
  }

  return {
    internal: {
      resolveInstanceId,
      refundBudgetInTx,
      checkExclusiveKeysInTx,
      reserveAndInsertRunsInTx,
      appendTriggerPostAndPatchRunsInTx,
      reserveTriggerPostAndRunsInTx,
      settleRunInTx,
      recordRunPeerActionFailureInTx,
      clearRunPeerActionFailureInTx,
    },

    methods: {
      reserveRuns({
        caseId,
        segment = null,
        triggerPostId = null,
        triggerPost = null,
        runs = [],
        instanceId = null,
        expectedCaseState = null,
        expectedSegment = null,
        returnHoldForPostId = null,
        returnHoldCount = 0,
        useReturnHoldPostId = null,
      } = {}) {
        ctx.assertOpen();
        const hasTriggerPostId = triggerPostId !== null && triggerPostId !== undefined;
        const hasTriggerPost = triggerPost !== null && triggerPost !== undefined;
        if (hasTriggerPostId === hasTriggerPost) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reserveRuns 必须且仅能指定 triggerPostId 或 triggerPost 其一。');
        }
        if (hasTriggerPost && !isPlainObject(triggerPost)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reserveRuns.triggerPost 必须是 JSON 对象。');
        }
        const effectiveInstanceId = resolveInstanceId(instanceId);
        const ts = ctx.clock();
        return ctx.withTx(() => {
          const caseRow = stmtCaseById.get(caseId);
          if (!caseRow) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${caseId}`);
          }
          if (caseRow.state === 'closed') {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `委托 ${caseId} 已关闭，不可预留新运行。`);
          }
          if (expectedCaseState !== null && caseRow.state !== expectedCaseState) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `委托 ${caseId} 状态已变更为 ${caseRow.state}（期望 ${expectedCaseState}），取消预留。`,
              { reason: 'state_changed_before_reserve' },
            );
          }
          if (expectedSegment !== null && caseRow.segment !== expectedSegment) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `委托 ${caseId} 段号已变更为 ${caseRow.segment}（期望 ${expectedSegment}），取消预留。`,
              { reason: 'state_changed_before_reserve' },
            );
          }
          const effectiveSegment = Number.isSafeInteger(segment) && segment >= 1 ? segment : caseRow.segment;
          return reserveTriggerPostAndRunsInTx({
            caseRow,
            segment: effectiveSegment,
            triggerPostId,
            triggerPost,
            runs,
            instanceId: effectiveInstanceId,
            ts,
            returnHoldForPostId,
            returnHoldCount,
            useReturnHoldPostId,
          });
        });
      },

      refundBudget({ caseId, amount = 0, holdPostId = null, refundHold = true } = {}) {
        ctx.assertOpen();
        const ts = ctx.clock();
        return ctx.withTx(() => {
          const caseRow = stmtCaseById.get(caseId);
          if (!caseRow) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${caseId}`);
          }
          return refundBudgetInTx({ caseRow, amount, holdPostId, refundHold, ts });
        });
      },

      applyRunEvent({ runId, instanceId = null, event } = {}) {
        ctx.assertOpen();
        if (!isPlainObject(event) || typeof event.type !== 'string') {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'applyRunEvent 需要合法事件对象。');
        }
        const ts = ctx.clock();
        return ctx.withTx(() => {
          assertActiveInstanceId(ctx, instanceId);
          const runRow = stmtRunById.get(runId);
          if (!runRow) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `运行不存在：${runId}`);
          }
          if (instanceId !== null && instanceId !== runRow.instance_id) {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `实例代次不匹配（期望 ${runRow.instance_id}，实际 ${instanceId}）。`);
          }
          if (isTerminalRunStatus(runRow.status) && event.type !== 'execution_observed') {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `运行 ${runId} 已终态（${runRow.status}），拒绝应用 ${event.type}。`);
          }

          let status = runRow.status;
          let sendState = runRow.send_state;
          let activityText = runRow.activity_text;
          let turnId = runRow.turn_id;
          let sessionKey = runRow.session_key;
          let memoryKey = runRow.memory_key;
          let startedAt = runRow.started_at;
          let binding = parseStoredJson(runRow.binding_json, 'runs.binding_json');
          let execution = parseStoredJson(runRow.execution_json, 'runs.execution_json');

          if (event.type === 'started') {
            status = 'running';
            if (startedAt === null) startedAt = ts;
            if (typeof event.activityText === 'string') activityText = event.activityText.slice(0, 200);
            const hasStartedBinding = isPlainObject(event.binding);
            const hasStartedObserved = isPlainObject(event.observed);
            if (hasStartedBinding || hasStartedObserved) {
              const merged = mergeBindingAndObserved({
                binding,
                execution,
                bindingPatch: hasStartedBinding ? event.binding : null,
                observedPatch: hasStartedObserved ? event.observed : null,
              });
              binding = merged.binding;
              execution = merged.execution;
            }
            const startedTurnId = pickNonEmptyString(
              event.turnId,
              hasStartedBinding ? event.binding.turnId : null,
            );
            if (startedTurnId) turnId = startedTurnId;
            if (hasStartedBinding || event.sessionKey !== undefined || event.memoryKey !== undefined) {
              const syncedKeys = applyExclusiveKeysInTx({
                runRow,
                event,
                binding,
                sessionKey,
                memoryKey,
                ts,
                checkPendingThread: false,
              });
              sessionKey = syncedKeys.sessionKey;
              memoryKey = syncedKeys.memoryKey;
            }
          } else if (event.type === 'sending') {
            sendState = 'sending';
          } else if (event.type === 'reserve_keys' || event.type === 'bound') {
            if (event.type === 'bound') {
              sendState = 'bound';
              const hasBoundBinding = isPlainObject(event.binding);
              const merged = mergeBindingAndObserved({
                binding,
                execution,
                bindingPatch: hasBoundBinding ? event.binding : null,
                observedPatch: isPlainObject(event.observed) ? event.observed : null,
              });
              binding = merged.binding;
              execution = merged.execution;
              const boundTurnId = pickNonEmptyString(
                event.turnId,
                hasBoundBinding ? event.binding.turnId : null,
              );
              if (boundTurnId) turnId = boundTurnId;
            } else if (isPlainObject(event.binding)) {
              binding = mergePatchSkippingUndefined(binding, event.binding);
              if (
                typeof event.binding.sessionResetReason === 'string' &&
                event.binding.sessionResetReason.trim() &&
                !event.binding.pendingThreadId
              ) {
                delete binding.pendingThreadId;
                delete binding.resumedFromRunId;
              } else if (
                (typeof event.binding.resumedFromRunId === 'string' && event.binding.resumedFromRunId.trim()) ||
                (typeof event.binding.pendingThreadId === 'string' && event.binding.pendingThreadId.trim())
              ) {
                delete binding.sessionResetReason;
              }
            }
            if (typeof event.inlinePeerActive === 'boolean') {
              execution = { ...execution, inlinePeerActive: event.inlinePeerActive };
            }
            const syncedKeys = applyExclusiveKeysInTx({
              runRow,
              event,
              binding,
              sessionKey,
              memoryKey,
              ts,
              checkPendingThread: event.type === 'reserve_keys',
            });
            sessionKey = syncedKeys.sessionKey;
            memoryKey = syncedKeys.memoryKey;
          } else if (event.type === 'activity') {
            if (typeof event.activityText === 'string') activityText = event.activityText.slice(0, 200);
          } else if (event.type === 'stopping') {
            status = 'stopping';
            if (typeof event.activityText === 'string') activityText = event.activityText.slice(0, 200);
          } else if (event.type === 'execution_observed') {
            if (isPlainObject(event.observed)) {
              execution = {
                ...execution,
                observed: mergePatchSkippingUndefined(execution.observed, event.observed),
              };
            }
          } else {
            throw new ContractError(ERROR_CODES.INVALID_INPUT, `未知 run 事件类型：${event.type}`);
          }

          try {
            stmtApplyRunEvent.run(
              status,
              sendState,
              activityText,
              turnId,
              sessionKey,
              memoryKey,
              JSON.stringify(binding),
              JSON.stringify(execution),
              startedAt,
              ts,
              runRow.id,
            );
          } catch (err) {
            if (isUniqueConstraintError(err)) {
              throw new ContractError(ERROR_CODES.BUSY, `运行绑定唯一键冲突：${err.message}`);
            }
            throw err;
          }
          return hydrateRunRaw(stmtRunById.get(runRow.id));
        });
      },

      settleRun({
        runId,
        instanceId = null,
        status,
        reason = null,
        result = null,
        bindingPatch = null,
        observedPatch = null,
        stopEvidence = undefined,
        stopVerified = undefined,
        activityText = null,
        releaseWrite = true,
        releaseSession = null,
        refundBudget = false,
        preStartBlocked = false,
        returnHoldPostId = null,
        deliveryPost = null,
        replyPost = null,
        updateCurrentV = undefined,
      } = {}) {
        ctx.assertOpen();
        const ts = ctx.clock();
        return ctx.withTx(() =>
          settleRunInTx({
            runId,
            instanceId,
            status,
            reason,
            result,
            bindingPatch,
            observedPatch,
            stopEvidence,
            stopVerified,
            activityText,
            releaseWrite,
            releaseSession,
            refundBudget,
            preStartBlocked,
            returnHoldPostId,
            deliveryPost,
            replyPost,
            updateCurrentV,
            ts,
          }),
        );
      },

      recordRunPeerActionFailure({ runId, failure } = {}) {
        ctx.assertOpen();
        const ts = ctx.clock();
        return ctx.withTx(() => recordRunPeerActionFailureInTx(runId, failure, ts));
      },
    },
  };
}
