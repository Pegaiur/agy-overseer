// v4 Cases 核心写状态机：建案、控制重放、停止预占/定稿、Run 预留/事件/结算/退款、崩溃恢复与唤醒清理（零静态 node:sqlite）。
import path from 'node:path';
import {
  buildCanonicalIntentForIdempotency,
  getCaseTemplateDefaults,
} from '../shared/case.mjs';
import { ContractError, ERROR_CODES, canonicalJson, extractTextPreview } from '../shared/contract.mjs';
import {
  detectUnverifiedStop,
  isActiveRunStatus,
  isEquivalentSessionKey,
  isPlainObject,
  isTerminalRunStatus,
  normalizeCodexThreadKey,
} from '../shared/primitives.mjs';
import { parseExecutionSnapshot } from '../shared/workers.mjs';
import { foldPathForCompare } from '../shared/workspace.mjs';
import {
  assertActiveInstanceId,
  isUniqueConstraintError,
  parseStoredJson,
} from './common.mjs';
import {
  createCasesQueriesDomain,
  hydrateRunRaw,
  normalizePendingWakesArray,
} from './cases-queries.mjs';
import {
  createCasesWorkspacesDomain,
  normalizeLexicalCheckout,
  normalizeWorkspaceMeta,
} from './cases-workspaces.mjs';
import { hydratePost, verifyControlReplay } from './posts.mjs';
import {
  initVisibilityStatements,
  loadBlindVisibilityContext,
  loadBlockingBlindSolicit,
} from './visibility.mjs';

function normalizeMemberSessionKey(rawKey, adapter = null) {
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

function extractExclusiveKeysFromEvent(event, adapter = null) {
  const binding = isPlainObject(event?.binding) ? event.binding : {};
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const rawSess = pick(event?.sessionKey) ?? pick(binding.sessionKey);
  const rawThreadId = pick(binding.threadId);
  const rawOtherSess = pick(binding.acpSessionId) ?? pick(binding.sessionId);
  let sessionKey = null;
  if (rawSess) {
    sessionKey = normalizeMemberSessionKey(rawSess, adapter);
  } else if (rawThreadId) {
    sessionKey = normalizeCodexThreadKey(rawThreadId);
  } else if (rawOtherSess) {
    sessionKey = rawOtherSess;
  }
  const rawMemoryKey = pick(event?.memoryKey) ?? pick(binding.memoryKey);
  const rawHermesHome = pick(binding.hermesHome);
  const memoryKey =
    rawMemoryKey ??
    (rawHermesHome ? `hermes-home:${foldPathForCompare(rawHermesHome)}` : null);
  return { sessionKey, memoryKey };
}

function upsertPendingWakeInConfig(configObj, wake) {
  const base = isPlainObject(configObj) ? { ...configObj } : {};
  const list = normalizePendingWakesArray(base.pendingWakes);
  const idx = list.findIndex((item) => item.waitId === wake.waitId);
  const entry = {
    waitId: wake.waitId,
    runId: wake.runId || wake.waitId,
    status: wake.status,
    endedAt: Number.isSafeInteger(wake.endedAt) ? wake.endedAt : null,
  };
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  base.pendingWakes = list;
  return base;
}

function buildStopCanonicalIntent(input) {
  if (!isPlainObject(input)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'stop 入参必须是对象。');
  }
  if (typeof input.caseId === 'string' && input.caseId.trim()) {
    const rev = Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 1
      ? input.expectedRevision
      : null;
    const intent = {
      action: 'stop',
      target: 'case',
      caseId: input.caseId.trim(),
      ...(rev !== null ? { expectedRevision: rev } : {}),
    };
    return { intent, canonical: canonicalJson(intent) };
  }
  if (typeof input.runId === 'string' && input.runId.trim()) {
    const intent = {
      action: 'stop',
      target: 'run',
      runId: input.runId.trim(),
    };
    return { intent, canonical: canonicalJson(intent) };
  }
  throw new ContractError(ERROR_CODES.INVALID_INPUT, 'stop 必须指定 runId 或 caseId。');
}

function defaultAdapterForMember(member) {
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
 * 装配 v4 Cases 领域（组合 workspaces / queries 子域，全部静态 SQL 启动期预编译）。
 */
export function createCasesDomain(ctx, postsDomain) {
  const { db } = ctx;
  initVisibilityStatements(db);
  const workspacesDomain = createCasesWorkspacesDomain(ctx);
  const queriesDomain = createCasesQueriesDomain(ctx, postsDomain, workspacesDomain);

  const stmtCaseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const stmtRunById = db.prepare('SELECT * FROM runs WHERE id = ?');
  const stmtActiveRunsByKey = db.prepare(
    `SELECT id, case_id, status, session_key, memory_key
     FROM runs
     WHERE released_at IS NULL AND (session_key IN (?, ?) OR memory_key = ?)`,
  );
  const stmtOpenCaseRunsByKey = db.prepare(
    `SELECT r.id, r.case_id, r.session_key, r.memory_key
     FROM runs r
     JOIN cases c ON c.id = r.case_id
     WHERE c.state <> 'closed' AND c.id <> ? AND (r.session_key IN (?, ?) OR r.memory_key = ?)`,
  );
  const stmtOpenCasesOther = db.prepare(
    "SELECT id, state, members_json FROM cases WHERE state <> 'closed' AND id <> ?",
  );
  const stmtInsertCase = db.prepare(
    `INSERT INTO cases (
      id, template, project_id, project_root, title, brief, actor_subject, conversation_id,
      config_json, members_json, state, reason, revision, segment, remaining_runs,
      return_holds_json, current_v, current_q, created_at, updated_at, closed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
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
  const stmtUpdateCaseControl = db.prepare(
    `UPDATE cases
     SET state = ?,
         reason = ?,
         revision = ?,
         segment = ?,
         remaining_runs = ?,
         current_v = ?,
         updated_at = ?,
         closed_at = ?
     WHERE id = ?`,
  );
  const stmtUpdateCaseCurrentV = db.prepare(
    'UPDATE cases SET current_v = ?, updated_at = ? WHERE id = ?',
  );
  const stmtUpdateCaseConfig = db.prepare(
    'UPDATE cases SET config_json = ?, updated_at = ? WHERE id = ?',
  );
  const stmtUpdatePostReceipt = db.prepare('UPDATE posts SET receipt_json = ? WHERE id = ?');
  const stmtReleaseRun = db.prepare(
    `UPDATE runs
     SET released_at = COALESCE(released_at, ?),
         binding_json = ?,
         updated_at = ?
     WHERE id = ?`,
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
         result_json = COALESCE(?, result_json),
         updated_at = ?,
         ended_at = COALESCE(ended_at, ?),
         released_at = COALESCE(released_at, ?)
     WHERE id = ?`,
  );
  const stmtOrphanedRuns = db.prepare(
    `SELECT id, case_id FROM runs
     WHERE instance_id <> ?
       AND status IN ('starting','running','stopping')`,
  );
  const stmtMarkRunLost = db.prepare(
    `UPDATE runs
     SET status = 'unknown',
         reason = 'handle_lost',
         activity_text = 'Sidecar 重启导致原句柄丢失，请核查现场',
         updated_at = ?,
         ended_at = COALESCE(ended_at, ?)
     WHERE id = ?`,
  );
  const stmtPendingStopControls = db.prepare(
    `SELECT id, case_id, segment, request_id, payload_json, receipt_json
     FROM posts
     WHERE kind = 'control'
       AND receipt_json IS NOT NULL
       AND json_extract(receipt_json, '$.pending') = 1`,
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
  function refundBudgetInTx({ caseRow, amount = 0, holdPostId = null, refundHold = true, ts }) {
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

  function checkExclusiveKeysInTx({ caseId, excludeRunId = null, sessionKey = null, memoryKey = null }) {
    if (!sessionKey && !memoryKey) return;
    const sessArg = sessionKey ?? null;
    const memArg = memoryKey ?? null;
    const [sessKeyA, sessKeyB] = getSessionKeyEquivalents(sessArg);

    const runHits = stmtActiveRunsByKey.all(sessKeyA, sessKeyB, memArg);
    for (const hit of runHits) {
      if (excludeRunId && hit.id === excludeRunId) continue;
      if (sessArg && isEquivalentSessionKey(hit.session_key, sessArg)) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `session_key=${sessArg} 仍被未释放 Run（${hit.id}）占用。`,
          { reason: 'session_key_busy', conflictingRunIds: [hit.id] },
        );
      }
      if (memArg && hit.memory_key === memArg) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `memory_key=${memArg} 仍被未释放 Run（${hit.id}）占用。`,
          { reason: 'memory_key_busy', conflictingRunIds: [hit.id] },
        );
      }
    }

    const openRunHits = stmtOpenCaseRunsByKey.all(caseId, sessKeyA, sessKeyB, memArg);
    for (const hit of openRunHits) {
      if (excludeRunId && hit.id === excludeRunId) continue;
      if (sessArg && isEquivalentSessionKey(hit.session_key, sessArg)) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `session_key=${sessArg} 仍被未关闭委托（${hit.case_id}）的历史 Run（${hit.id}）占用。`,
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
      const memoryKey = Object.hasOwn(spec, 'memoryKey') ? (spec.memoryKey ?? null) : (member.memoryKey ?? null);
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
      if (sessionKey && member.sessionKey !== sessionKey) {
        member.sessionKey = sessionKey;
        membersDirty = true;
      }
      if (memoryKey && member.memoryKey !== memoryKey) {
        member.memoryKey = memoryKey;
        membersDirty = true;
      }

      const execPayload = buildExecutionPayload(member, adapter, spec.executionSnapshot ?? spec.execution);

      const caseConfig = parseStoredJson(caseRow.config_json, 'cases.config_json');
      const caseWs = isPlainObject(caseConfig.workspace) ? caseConfig.workspace : null;
      const fallbackCaseWs =
        caseWs &&
        (caseWs.mode === 'direct' || !caseWs.mode) &&
        (caseWs.checkoutRoot || caseWs.checkoutKey)
          ? caseWs
          : null;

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
          JSON.stringify(isPlainObject(spec.input) ? spec.input : {}),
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

  function validateCloseRefInTx(caseId, kindLabel, refValue, blindCtx) {
    if (refValue === undefined || refValue === null) return null;
    if (Number.isSafeInteger(refValue) && refValue >= 1) {
      const post = postsDomain.internal.getPostRawById(refValue);
      if (!post || post.caseId !== caseId) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `${kindLabel} 引用的帖 #${refValue} 不存在或不属于本委托。`);
      }
      if (kindLabel === 'reviewId' && blindCtx.unpublishedBlindSolicitIds.has(post.refPostId)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 指向尚未齐卷公开的盲审答卷，拒绝作为结案依据。');
      }
      if (kindLabel === 'reviewId' && blindCtx.hiddenReplyPostIds.has(post.id)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 指向未公开盲审答卷，拒绝作为结案依据。');
      }
      return { kind: 'post', id: post.id };
    }
    if (typeof refValue === 'string' && refValue.trim()) {
      const runRow = stmtRunById.get(refValue.trim());
      if (!runRow || runRow.case_id !== caseId) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `${kindLabel} 引用的运行 ${refValue} 不存在或不属于本委托。`);
      }
      if (kindLabel === 'reviewId') {
        if (runRow.purpose !== 'review') {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `reviewId=${refValue} 对应的运行 purpose=${runRow.purpose} 不是评审运行。`);
        }
        if (blindCtx.hiddenRunIds.has(runRow.id) || blindCtx.unpublishedBlindSolicitIds.has(runRow.trigger_post_id)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reviewId 指向尚未齐卷公开的盲审评审运行，拒绝作为结案依据。');
        }
      }
      return { kind: 'run', id: runRow.id };
    }
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `${kindLabel} 格式非法。`);
  }

  return {
    startCase({
      actor = null,
      input,
      kind = null,
      project = null,
      workspace = null,
      instanceId = null,
      executionSnapshots = null,
      preStartKeysByMemberId = null,
      initialRuns = undefined,
      hasExplicitTarget = null,
      precomputedIntent = null,
    } = {}) {
      ctx.assertOpen();
      const rawInput = isPlainObject(input) ? input : {};
      const actorSubject = actor?.subject ?? rawInput.actorSubject ?? null;
      const conversationId = actor?.conversationId ?? rawInput.conversationId ?? null;

      const { normalized, intent, canonical } =
        precomputedIntent ?? buildCanonicalIntentForIdempotency(rawInput, { kind });
      if (normalized.action !== 'start') {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'startCase 仅接受 start 或 dispatch 意图。');
      }

      const explicitTargetFlag =
        hasExplicitTarget !== null
          ? Boolean(hasExplicitTarget)
          : Boolean(normalized.projectPath !== undefined || normalized.projectId !== undefined);
      const rawRoot =
        workspace?.cwd ??
        project?.workspace?.cwd ??
        project?.root ??
        normalized.projectPath ??
        workspace?.checkoutRoot ??
        null;
      const lexTarget = rawRoot !== null ? normalizeLexicalCheckout(rawRoot) : null;
      const frozenCwd = lexTarget ? lexTarget.checkoutRoot : null;
      const effectiveInstanceId = resolveInstanceId(instanceId);
      const ts = ctx.clock();

      return ctx.withTx(() => {
        // 幂等重放先于一切写入与冲突检查（跨 actor/conversationId 允许同号重放）
        const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(normalized.requestId);
        if (existingCtrl) {
          const replay = verifyControlReplay({
            existingPost: hydratePost(existingCtrl),
            canonicalIntent: canonical,
            frozenCwd,
            hasExplicitTarget: explicitTargetFlag,
          });
          return {
            receipt: replay.receipt,
            case: queriesDomain.internal.getCaseImpl(replay.post.caseId),
            replayed: true,
          };
        }

        if (!frozenCwd) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'startCase 需要有效的工作目录 project.root 或 projectPath。');
        }
        const projectId =
          (typeof project?.projectId === 'string' && project.projectId.trim()) ||
          normalized.projectId ||
          path.win32.basename(frozenCwd.replace(/\//g, '\\')) ||
          'workspace';

        const caseId = `case-${ctx.idGenerator()}`;
        const defaults = getCaseTemplateDefaults(normalized.template);
        const normalizedExplicitThreadKey = normalized.threadId
          ? normalizeCodexThreadKey(normalized.threadId)
          : null;
        const members = normalized.members.map((m, idx) => {
          const pre = isPlainObject(preStartKeysByMemberId) && isPlainObject(preStartKeysByMemberId[m.id])
            ? preStartKeysByMemberId[m.id]
            : null;
          const snap =
            (isPlainObject(executionSnapshots) ? executionSnapshots[m.id] : null) ??
            (Array.isArray(executionSnapshots) ? executionSnapshots[idx] : null) ??
            (isPlainObject(executionSnapshots) && executionSnapshots.snapshotVersion === 1 ? executionSnapshots : null);
          const memberAdapter = snap?.adapter ?? m.adapter ?? defaultAdapterForMember(m);
          let nextSessionKey = m.sessionKey ?? null;
          let nextMemoryKey = m.memoryKey ?? null;
          if (!nextSessionKey && pre && typeof pre.sessionKey === 'string' && pre.sessionKey.trim()) {
            nextSessionKey = pre.sessionKey.trim();
          }
          if (!nextSessionKey && normalizedExplicitThreadKey && memberAdapter === 'codex-gpt' && !normalized.independentReview) {
            nextSessionKey = normalizedExplicitThreadKey;
          }
          if (nextSessionKey && normalized.threadId && nextSessionKey === normalized.threadId) {
            nextSessionKey = normalizedExplicitThreadKey;
          } else if (nextSessionKey) {
            nextSessionKey = normalizeMemberSessionKey(nextSessionKey, memberAdapter);
          }
          if (!nextMemoryKey && pre && typeof pre.memoryKey === 'string' && pre.memoryKey.trim()) {
            nextMemoryKey = pre.memoryKey.trim();
          }
          if (nextSessionKey === (m.sessionKey ?? null) && nextMemoryKey === (m.memoryKey ?? null)) {
            return m;
          }
          return {
            ...m,
            ...(nextSessionKey ? { sessionKey: nextSessionKey } : {}),
            ...(nextMemoryKey ? { memoryKey: nextMemoryKey } : {}),
          };
        });
        const wsSrc = isPlainObject(workspace) ? workspace : (isPlainObject(project?.workspace) ? project.workspace : null);
        const probedWsMeta = normalizeWorkspaceMeta(
          (typeof wsSrc?.checkoutRoot === 'string' && wsSrc.checkoutRoot.trim()) ||
            (typeof project?.root === 'string' && project.root.trim()) ||
            frozenCwd,
          wsSrc,
          { fallbackCwd: frozenCwd },
        );
        const configWorkspace = probedWsMeta
          ? {
              ...normalized.workspace,
              cwd: probedWsMeta.cwd,
              checkoutRoot: probedWsMeta.checkoutRoot,
              checkoutKey: probedWsMeta.checkoutKey,
              repoKey: probedWsMeta.repoKey,
              cwdRel: probedWsMeta.cwdRel,
              gitState: probedWsMeta.gitState,
              ...(probedWsMeta.gitProbeAnchor ? { gitProbeAnchor: probedWsMeta.gitProbeAnchor } : {}),
            }
          : normalized.workspace;
        const config = {
          workspace: configWorkspace,
          maxRuns: normalized.maxRuns,
          maxReworks: normalized.maxReworks,
          startMode: normalized.startMode,
          independentReview: normalized.independentReview,
          peerMode: normalized.peerMode,
          ...(normalized.entryPaths ? { entryPaths: normalized.entryPaths } : {}),
          ...(normalized.sourceRunId ? { sourceRunId: normalized.sourceRunId } : {}),
          ...(normalized.sourceMode ? { sourceMode: normalized.sourceMode } : {}),
          ...(normalized.threadId ? { threadId: normalized.threadId } : {}),
          ...(normalized.ephemeral === true ? { ephemeral: true } : {}),
          ...(normalized.imagePaths ? { imagePaths: normalized.imagePaths } : {}),
        };

        // 0) 确定初始 Run 列表（single 模板默认最小 3 行写入：cases + control post + runs）
        let runSpecs = [];
        if (initialRuns !== undefined) {
          runSpecs = Array.isArray(initialRuns) ? initialRuns : [];
        } else if (normalized.template === 'single') {
          const m = members[0];
          const snap =
            (isPlainObject(executionSnapshots) ? executionSnapshots[m.id] : null) ??
            (Array.isArray(executionSnapshots) ? executionSnapshots[0] : null) ??
            (isPlainObject(executionSnapshots) && executionSnapshots.snapshotVersion === 1 ? executionSnapshots : null);
          const mainCheckoutRoot = project?.root ?? normalized.projectPath ?? null;
          const mainCheckoutFolded = mainCheckoutRoot ? normalizeLexicalCheckout(mainCheckoutRoot).foldedRoot : null;
          const wsCheckoutFolded =
            workspace && typeof workspace.checkoutRoot === 'string' && workspace.checkoutRoot.trim()
              ? normalizeLexicalCheckout(workspace.checkoutRoot).foldedRoot
              : null;
          const hasIsolatedWorktree = Boolean(
            wsCheckoutFolded &&
            (
              (workspace.kind === 'worktree' && (!mainCheckoutFolded || wsCheckoutFolded !== mainCheckoutFolded)) ||
              (mainCheckoutFolded && wsCheckoutFolded !== mainCheckoutFolded)
            ),
          );
          let singleWs = null;
          let deferWorkspaceLock = false;
          if (normalized.workspace.mode === 'reuse') {
            singleWs = null;
          } else if (normalized.workspace.mode === 'worktree') {
            if (hasIsolatedWorktree) {
              singleWs = { ...workspace, kind: 'worktree' };
            } else {
              singleWs = null;
              deferWorkspaceLock = true;
            }
          } else if (m.access === 'write') {
            singleWs = hasIsolatedWorktree
              ? workspace
              : (probedWsMeta ?? workspace ?? { kind: 'direct', checkoutRoot: frozenCwd });
          } else {
            singleWs = workspace ?? null;
          }
          runSpecs = [
            {
              memberId: m.id,
              purpose: m.purpose,
              access: m.access,
              adapter: snap?.adapter ?? m.adapter ?? defaultAdapterForMember(m),
              workspace: singleWs,
              workspaceId: normalized.workspace.mode === 'reuse' ? normalized.workspace.workspaceId : null,
              deferWorkspaceLock,
              sessionKey: m.sessionKey ?? null,
              memoryKey: m.memoryKey ?? null,
              executionSnapshot: snap,
              input: {
                brief: normalized.brief,
                ...(normalized.workspace.scope ? { scope: normalized.workspace.scope } : {}),
                ...(normalized.imagePaths ? { imagePaths: normalized.imagePaths } : {}),
              },
            },
          ];
        }

        // 0b) 校验同委托重复键，并仅对不会立即进入 reserveAndInsertRunsInTx 的成员做跨库互斥检查（避免同事务双检）
        const reservedMemberIds = new Set(runSpecs.map((s) => s?.memberId).filter(Boolean));
        const startSessionKeys = new Set();
        const startMemoryKeys = new Set();
        for (const m of members) {
          if (m.sessionKey) {
            if (startSessionKeys.has(m.sessionKey)) {
              throw new ContractError(ERROR_CODES.BUSY, `同委托成员存在重复 session_key：${m.sessionKey}`, { reason: 'session_key_busy' });
            }
            startSessionKeys.add(m.sessionKey);
          }
          if (m.memoryKey) {
            if (startMemoryKeys.has(m.memoryKey)) {
              throw new ContractError(ERROR_CODES.BUSY, `同委托成员存在重复 memory_key：${m.memoryKey}`, { reason: 'memory_key_busy' });
            }
            startMemoryKeys.add(m.memoryKey);
          }
          if (!reservedMemberIds.has(m.id)) {
            checkExclusiveKeysInTx({
              caseId,
              sessionKey: m.sessionKey ?? null,
              memoryKey: m.memoryKey ?? null,
            });
          }
        }

        // 1) 先插父行 cases（current_v / current_q 为 NULL，避免循环外键违规）
        stmtInsertCase.run(
          caseId,
          normalized.template,
          projectId,
          frozenCwd,
          normalized.title,
          normalized.brief,
          actorSubject,
          conversationId,
          JSON.stringify(config),
          JSON.stringify(members),
          'running',
          'started',
          1,
          1,
          normalized.maxRuns ?? defaults.maxRuns,
          '{}',
          ts,
          ts,
        );

        // 1b) 新建 Case 且 mode='reuse' 时（无论初始 runSpecs 是否为空）均校验目标空闲并认领归属
        if (normalized.workspace.mode === 'reuse' && normalized.workspace.workspaceId) {
          workspacesDomain.internal.claimWorkspaceForNewCaseInTx(normalized.workspace.workspaceId, caseId, ts);
        }

        const primaryRunId = runSpecs.length === 1 ? (runSpecs[0].runId || `run-${ctx.idGenerator()}`) : null;
        if (runSpecs.length === 1 && !runSpecs[0].runId) {
          runSpecs[0] = { ...runSpecs[0], runId: primaryRunId };
        }

        const receipt = {
          accepted: true,
          requestId: normalized.requestId,
          caseId,
          ...(primaryRunId ? { runId: primaryRunId } : {}),
          segment: 1,
          revision: 1,
          waitId: `${caseId}.s1`,
        };

        // 3) 插入 control 帖（此时 source_run_id 为 NULL，保持合法外键顺序）
        const controlPost = postsDomain.internal.appendControlPostInTx({
          caseId,
          segment: 1,
          requestId: normalized.requestId,
          payload: {
            action: 'start',
            template: normalized.template,
            intent,
            canonicalIntent: canonical,
            frozenCwd,
          },
          receipt,
          createdAt: ts,
        });

        // 4) 创建初始 Runs 并按需条件更新 workspaces 写锁
        let createdRuns = [];
        if (runSpecs.length > 0) {
          const caseRow = stmtCaseById.get(caseId);
          const reserved = reserveAndInsertRunsInTx({
            caseRow,
            segment: 1,
            triggerPostId: controlPost.id,
            runSpecs,
            instanceId: effectiveInstanceId,
            ts,
          });
          createdRuns = reserved.runs;
        }

        return {
          receipt,
          case: queriesDomain.internal.getCaseImpl(caseId),
          runs: createdRuns,
          replayed: false,
        };
      });
    },

    controlCase({ actor = null, input, precomputedIntent = null } = {}) {
      ctx.assertOpen();
      const rawInput = isPlainObject(input) ? input : {};
      const { normalized, intent, canonical } =
        precomputedIntent ?? buildCanonicalIntentForIdempotency(rawInput, { kind: 'case' });
      if (normalized.action === 'start') {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'controlCase 不接受 start 动作，请使用 startCase。');
      }
      const ts = ctx.clock();

      return ctx.withTx(() => {
        // 幂等重放判定严格先于 expectedRevision 与业务状态检查
        const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(normalized.requestId);
        if (existingCtrl) {
          const replay = verifyControlReplay({
            existingPost: hydratePost(existingCtrl),
            canonicalIntent: canonical,
            hasExplicitTarget: false,
          });
          return {
            receipt: replay.receipt,
            case: queriesDomain.internal.getCaseImpl(replay.post.caseId),
            replayed: true,
          };
        }

        const caseRow = stmtCaseById.get(normalized.caseId);
        if (!caseRow) {
          throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${normalized.caseId}`);
        }
        if (caseRow.revision !== normalized.expectedRevision) {
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `委托版本不匹配（期望 revision=${normalized.expectedRevision}，当前 revision=${caseRow.revision}）。`,
          );
        }

        let nextState = caseRow.state;
        let nextReason = caseRow.reason;
        let nextSegment = caseRow.segment;
        const nextRevision = caseRow.revision + 1;
        let nextRemaining = caseRow.remaining_runs;
        let nextCurrentV = caseRow.current_v;
        let nextClosedAt = caseRow.closed_at;
        let extraReceipt = {};

        if (normalized.action === 'pause') {
          if (caseRow.state === 'closed') {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `委托 ${caseRow.id} 已关闭，不可暂停。`);
          }
          nextState = 'waiting';
          nextReason = normalized.reason || 'paused';
        } else if (normalized.action === 'resume') {
          if (caseRow.state !== 'waiting') {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `仅 waiting 状态委托可恢复（当前 state=${caseRow.state}）。`,
            );
          }
          // 仅当未公开盲审仍有在途评审或已齐卷待公开时阻止 resume(next='review')；
          // 所有评审 Run 均已终态且缺必答卷时允许显式开立新 Q 重审（旧 Q 答卷仍永久封存）。
          if ((normalized.next ?? 'continue') === 'review') {
            const blocker = loadBlockingBlindSolicit(db, caseRow.id);
            if (blocker.blocked) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `委托 ${caseRow.id} 存在尚未结清的独立盲审（Q=#${blocker.pendingSolicitId ?? caseRow.current_q ?? '?'}，状态=${blocker.state}），禁止 resume(next='review') 隐式覆盖；请先显式 publish 或等待旧盲审结清。`,
                {
                  reason: 'blind_review_pending',
                  pendingSolicitId: blocker.pendingSolicitId ?? caseRow.current_q ?? null,
                  blindState: blocker.state,
                },
              );
            }
          }
          nextState = 'running';
          nextReason = normalized.next ?? 'continue';
          nextSegment = caseRow.segment + 1;
          nextRemaining += normalized.extraRuns || 0;
          extraReceipt = {
            previousSegment: caseRow.segment,
            extraRuns: normalized.extraRuns || 0,
            next: nextReason,
          };
        } else if (normalized.action === 'close') {
          if (caseRow.state === 'closed') {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `委托 ${caseRow.id} 已处于 closed 状态。`);
          }
          const blindCtx = loadBlindVisibilityContext(db, caseRow.id);
          const acceptRef = validateCloseRefInTx(caseRow.id, 'acceptVersion', normalized.acceptVersion, blindCtx);
          validateCloseRefInTx(caseRow.id, 'reviewId', normalized.reviewId, blindCtx);
          if (acceptRef?.kind === 'post') {
            nextCurrentV = acceptRef.id;
          }
          nextState = 'closed';
          nextReason = 'closed';
          nextClosedAt = ts;
          // 仅释放无活跃/未核实写占位的工作树归属；若 writer_run_id 非空，保留待 release
          workspacesDomain.internal.releaseWorkspaceOwnerIfIdleInTx(caseRow.id, ts);
          extraReceipt = {
            ...(normalized.acceptVersion !== undefined ? { acceptVersion: normalized.acceptVersion } : {}),
            ...(normalized.reviewId !== undefined ? { reviewId: normalized.reviewId } : {}),
          };
        } else if (normalized.action === 'release') {
          const runRow = stmtRunById.get(normalized.runId);
          if (!runRow || runRow.case_id !== caseRow.id) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `未在委托 ${caseRow.id} 中找到 Run：${normalized.runId}`);
          }
          if (isActiveRunStatus(runRow.status)) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `Run ${runRow.id} 仍处于在途状态（${runRow.status}），禁止显式释放占位。`,
            );
          }
          if (normalized.confirmedStopped === false) {
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              'confirmedStopped=false，尚未确认原进程停稳，拒绝释放占位。',
            );
          }
          let releasedWsCount = 0;
          if (normalized.workspaceId) {
            const wsRow = workspacesDomain.internal.getWorkspaceRowById(normalized.workspaceId);
            if (!wsRow) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `工作树不存在：${normalized.workspaceId}`);
            }
            if (runRow.workspace_id !== normalized.workspaceId) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `Run ${runRow.id} 绑定的工作树（${runRow.workspace_id ?? 'none'}）与请求释放的 workspaceId（${normalized.workspaceId}）不一致，拒绝错解。`,
              );
            }
            if (wsRow.writer_run_id !== null && wsRow.writer_run_id !== runRow.id) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `工作树 ${wsRow.id} 当前写占位属于其他 Run（${wsRow.writer_run_id}），拒绝错解。`,
              );
            }
            releasedWsCount = workspacesDomain.internal.releaseWorkspaceWriteByRunAndWsInTx(
              runRow.id,
              normalized.workspaceId,
              ts,
            );
          } else {
            releasedWsCount = workspacesDomain.internal.releaseWorkspaceWriteByRunInTx(runRow.id, ts);
          }
          if (caseRow.state === 'closed') {
            workspacesDomain.internal.releaseWorkspaceOwnerIfIdleInTx(caseRow.id, ts);
          }
          const binding = parseStoredJson(runRow.binding_json, 'runs.binding_json');
          binding.explicitRelease = {
            requestId: normalized.requestId,
            releasedAt: ts,
            actorSubject: actor?.subject ?? null,
            ...(normalized.note !== undefined ? { note: normalized.note } : {}),
            ...(normalized.confirmedStopped !== undefined ? { confirmedStopped: normalized.confirmedStopped } : {}),
          };
          stmtReleaseRun.run(ts, JSON.stringify(binding), ts, runRow.id);
          extraReceipt = {
            releasedRunId: runRow.id,
            releasedWorkspaceWrite: releasedWsCount > 0,
          };
        }

        stmtUpdateCaseControl.run(
          nextState,
          nextReason,
          nextRevision,
          nextSegment,
          nextRemaining,
          nextCurrentV,
          ts,
          nextClosedAt,
          caseRow.id,
        );

        const receipt = {
          accepted: true,
          action: normalized.action,
          requestId: normalized.requestId,
          caseId: caseRow.id,
          state: nextState,
          segment: nextSegment,
          revision: nextRevision,
          waitId: `${caseRow.id}.s${nextSegment}`,
          ...extraReceipt,
        };

        const controlPost = postsDomain.internal.appendControlPostInTx({
          caseId: caseRow.id,
          segment: nextSegment,
          requestId: normalized.requestId,
          payload: {
            action: normalized.action,
            intent,
            canonicalIntent: canonical,
            ...(actor?.subject ? { actorSubject: actor.subject } : {}),
          },
          receipt,
          createdAt: ts,
        });

        return {
          receipt,
          case: queriesDomain.internal.getCaseImpl(caseRow.id),
          controlPost,
          replayed: false,
        };
      });
    },

    reserveStopControl({ actor = null, input } = {}) {
      ctx.assertOpen();
      const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
      if (!requestId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reserveStopControl 缺少有效 requestId。');
      }
      const { intent, canonical } = buildStopCanonicalIntent(input);
      const ts = ctx.clock();
      return ctx.withTx(() => {
        const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(requestId);
        if (existingCtrl) {
          const replay = verifyControlReplay({
            existingPost: hydratePost(existingCtrl),
            canonicalIntent: canonical,
            hasExplicitTarget: false,
          });
          return {
            replayed: true,
            pending: replay.receipt?.pending === true,
            receipt: replay.receipt,
            post: replay.post,
            caseId: replay.post.caseId,
            segment: replay.post.segment,
          };
        }

        let targetCaseId;
        let targetSegment;
        if (intent.target === 'case') {
          const caseRow = stmtCaseById.get(intent.caseId);
          if (!caseRow) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${intent.caseId}`);
          }
          if (intent.expectedRevision !== undefined && caseRow.revision !== intent.expectedRevision) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `委托版本不匹配（期望 revision=${intent.expectedRevision}，当前 revision=${caseRow.revision}）。`,
            );
          }
          targetCaseId = caseRow.id;
          targetSegment = caseRow.segment;
        } else {
          const runRow = stmtRunById.get(intent.runId);
          if (!runRow) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `运行不存在：${intent.runId}`);
          }
          targetCaseId = runRow.case_id;
          targetSegment = runRow.segment;
        }

        const pendingReceipt = {
          accepted: true,
          pending: true,
          action: 'stop',
          requestId,
          caseId: targetCaseId,
          segment: targetSegment,
          ...(intent.target === 'run' ? { runId: intent.runId } : {}),
        };
        const post = postsDomain.internal.appendControlPostInTx({
          caseId: targetCaseId,
          segment: targetSegment,
          sourceRunId: null,
          requestId,
          payload: {
            ...intent,
            canonicalIntent: canonical,
            ...(actor?.subject ? { actorSubject: actor.subject } : {}),
          },
          receipt: pendingReceipt,
          createdAt: ts,
        });
        return {
          replayed: false,
          pending: true,
          receipt: pendingReceipt,
          post,
          caseId: targetCaseId,
          segment: targetSegment,
        };
      });
    },

    finalizeStopControl({ requestId, receipt } = {}) {
      ctx.assertOpen();
      const safeReqId = typeof requestId === 'string' ? requestId.trim() : '';
      if (!safeReqId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'finalizeStopControl 缺少有效 requestId。');
      }
      return ctx.withTx(() => {
        const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(safeReqId);
        if (!existingCtrl) {
          throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到待定稿的停止控制帖：${safeReqId}`);
        }
        const currentReceipt = existingCtrl.receipt_json
          ? parseStoredJson(existingCtrl.receipt_json, 'posts.receipt_json')
          : null;
        if (currentReceipt?.pending !== true) {
          return { receipt: currentReceipt, post: hydratePost(existingCtrl), alreadyFinalized: true };
        }
        const finalReceipt = {
          requestId: safeReqId,
          ...(isPlainObject(receipt) ? receipt : {}),
        };
        delete finalReceipt.pending;
        stmtUpdatePostReceipt.run(JSON.stringify(finalReceipt), existingCtrl.id);
        return {
          receipt: finalReceipt,
          post: postsDomain.internal.getPostRawById(existingCtrl.id),
          alreadyFinalized: false,
        };
      });
    },

    verifyControlReplayRequest({
      input,
      kind = null,
      workspace = null,
      hasExplicitTarget = false,
      precomputedIntent = null,
    } = {}) {
      ctx.assertOpen();
      const rawInput = isPlainObject(input) ? input : {};
      const { normalized, canonical } =
        precomputedIntent ?? buildCanonicalIntentForIdempotency(rawInput, { kind });
      const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(normalized.requestId);
      if (!existingCtrl) return null;
      const rawRoot =
        workspace?.cwd ??
        normalized.projectPath ??
        workspace?.checkoutRoot ??
        null;
      const lexTarget = rawRoot !== null ? normalizeLexicalCheckout(rawRoot) : null;
      const frozenCwd = lexTarget ? lexTarget.checkoutRoot : null;
      const replay = verifyControlReplay({
        existingPost: hydratePost(existingCtrl),
        canonicalIntent: canonical,
        frozenCwd,
        hasExplicitTarget: Boolean(hasExplicitTarget),
      });
      return replay.receipt;
    },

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
        let createdTriggerPost = null;
        let effectiveTriggerPostId = triggerPostId;
        let effectiveRuns = runs;
        if (hasTriggerPost) {
          const postKind = triggerPost.kind;
          if (postKind === 'solicit') {
            createdTriggerPost = postsDomain.internal.appendSolicitPostInTx({
              caseId,
              segment: effectiveSegment,
              fromMember: triggerPost.fromMember ?? null,
              toMembers: triggerPost.toMembers ?? [],
              refPostId: triggerPost.refPostId ?? null,
              sourceRunId: triggerPost.sourceRunId ?? null,
              payload: triggerPost.payload ?? {},
              createdAt: triggerPost.createdAt ?? ts,
            });
          } else {
            const postRes = postsDomain.internal.appendRunPostInTx({
              caseId,
              segment: effectiveSegment,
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
            createdTriggerPost = postRes.post;
          }
          effectiveTriggerPostId = createdTriggerPost.id;
          if (triggerPost.inputPostIdField) {
            effectiveRuns = runs.map((spec) => ({
              ...spec,
              input: { ...spec.input, [triggerPost.inputPostIdField]: createdTriggerPost.id },
            }));
          }
        }
        const effectiveReturnHoldForPostId =
          returnHoldForPostId !== null && returnHoldForPostId !== undefined
            ? returnHoldForPostId
            : (createdTriggerPost && returnHoldCount > 0 ? createdTriggerPost.id : null);
        const reserved = reserveAndInsertRunsInTx({
          caseRow,
          segment: effectiveSegment,
          triggerPostId: effectiveTriggerPostId,
          runSpecs: effectiveRuns,
          instanceId: effectiveInstanceId,
          ts,
          returnHoldForPostId: effectiveReturnHoldForPostId,
          returnHoldCount,
          useReturnHoldPostId,
        });
        return createdTriggerPost ? { ...reserved, triggerPost: createdTriggerPost } : reserved;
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

    bindWorkspace: workspacesDomain.methods.bindWorkspace,
    reattachWorkspace: workspacesDomain.methods.reattachWorkspace,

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
        } else if (event.type === 'sending') {
          sendState = 'sending';
        } else if (event.type === 'reserve_keys' || event.type === 'bound') {
          if (event.type === 'bound') {
            sendState = 'bound';
            if (isPlainObject(event.binding)) binding = { ...binding, ...event.binding };
            if (typeof event.turnId === 'string' && event.turnId.trim()) turnId = event.turnId.trim();
          }
          if (typeof event.inlinePeerActive === 'boolean') {
            execution = { ...execution, inlinePeerActive: event.inlinePeerActive };
          }
          const extracted = extractExclusiveKeysFromEvent(event, runRow.adapter);
          let nextSessionKey = extracted.sessionKey ?? sessionKey;
          if (extracted.sessionKey && sessionKey && isEquivalentSessionKey(extracted.sessionKey, sessionKey)) {
            nextSessionKey = extracted.sessionKey.startsWith('codex-thread:')
              ? extracted.sessionKey
              : sessionKey;
          }
          const nextMemoryKey = extracted.memoryKey ?? memoryKey;
          if (nextSessionKey !== sessionKey || nextMemoryKey !== memoryKey) {
            checkExclusiveKeysInTx({
              caseId: runRow.case_id,
              excludeRunId: runRow.id,
              sessionKey: nextSessionKey !== sessionKey ? nextSessionKey : null,
              memoryKey: nextMemoryKey !== memoryKey ? nextMemoryKey : null,
            });
            sessionKey = nextSessionKey;
            memoryKey = nextMemoryKey;
          }
          syncMemberKeysInTx(runRow.case_id, runRow.member_id, { sessionKey, memoryKey }, ts);
        } else if (event.type === 'activity') {
          if (typeof event.activityText === 'string') activityText = event.activityText.slice(0, 200);
        } else if (event.type === 'stopping') {
          status = 'stopping';
          if (typeof event.activityText === 'string') activityText = event.activityText.slice(0, 200);
        } else if (event.type === 'execution_observed') {
          if (isPlainObject(event.observed)) {
            execution = { ...execution, observed: { ...(execution.observed || {}), ...event.observed } };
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
      activityText = null,
      releaseWrite = true,
      releaseSession = null,
      refundBudget = false,
      preStartBlocked = false,
      returnHoldPostId = null,
      deliveryPost = null,
      replyPost = null,
    } = {}) {
      ctx.assertOpen();
      if (!isTerminalRunStatus(status)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `settleRun 仅接受终态状态：${String(status)}`);
      }
      const ts = ctx.clock();
      return ctx.withTx(() => {
        assertActiveInstanceId(ctx, instanceId);
        const runRow = stmtRunById.get(runId);
        if (!runRow) {
          throw new ContractError(ERROR_CODES.NOT_FOUND, `运行不存在：${runId}`);
        }
        // 严格防旧实例/失联回调篡改状态或释放新写者
        if (instanceId !== null && instanceId !== runRow.instance_id) {
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `旧实例回调（actual=${instanceId}, owner=${runRow.instance_id}）被拒绝，未修改状态或释放写占位。`,
          );
        }
        const unverifiedStop = detectUnverifiedStop({ result }, status, reason);
        const effectiveStatus = unverifiedStop.unverified ? 'unknown' : status;
        const effectiveReason = unverifiedStop.unverified && status !== 'unknown'
          ? unverifiedStop.reason
          : reason;
        // 严禁将完整 reportText 写回 runs.result_json
        let sanitizedResult = isPlainObject(result) ? { ...result } : result;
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
            };
          }
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `运行 ${runId} 已以 ${runRow.status} 终结，拒绝覆盖为 ${effectiveStatus}。`,
          );
        }

        const isUnknown = effectiveStatus === 'unknown';
        // unknown 状态诚实保留未核实写占位与会话/记忆占位；其余终态仅按原 runId 条件清 writer_run_id，保留 owner_case_id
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

        stmtSettleRun.run(
          effectiveStatus,
          effectiveReason,
          activityText,
          effectiveResult !== null ? JSON.stringify(effectiveResult) : null,
          ts,
          ts,
          nextReleasedAt,
          runRow.id,
        );

        let appendedPost = null;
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
          appendedPost = postsDomain.internal.appendRunPostInTx({
            caseId: runRow.case_id,
            segment: runRow.segment,
            kind: 'delivery',
            fromMember: deliveryPost.fromMember ?? runRow.member_id,
            toMembers: deliveryPost.toMembers ?? [],
            refPostId: deliveryPost.refPostId ?? null,
            sourceRunId: runRow.id,
            payload: deliveryPost.payload ?? {},
            createdAt: ts,
          });
          // 仅当运行已核实终结（非 unknown）且 Case 仍在同段 running 时更新 current_v
          if (!isUnknown && appendedPost?.created && appendedPost.post?.id) {
            const currentCaseRow = stmtCaseById.get(runRow.case_id);
            if (currentCaseRow && currentCaseRow.state === 'running' && runRow.segment === currentCaseRow.segment) {
              stmtUpdateCaseCurrentV.run(appendedPost.post.id, ts, runRow.case_id);
            }
          }
        }

        // 明确 refundBudget 或驱动标记 preStartBlocked（未投递）时退回预算；unknown 绝不退款
        if ((refundBudget || preStartBlocked === true) && !isUnknown) {
          const caseRow = stmtCaseById.get(runRow.case_id);
          refundBudgetInTx({
            caseRow,
            amount: 1,
            holdPostId: returnHoldPostId,
            refundHold: true,
            ts,
          });
        }

        return {
          run: hydrateRunRaw(stmtRunById.get(runRow.id)),
          alreadySettled: false,
          releasedWorkspaceWrite,
          ...(appendedPost ? { post: appendedPost.post, postCreated: appendedPost.created } : {}),
        };
      });
    },

    recover({ instanceId } = {}) {
      ctx.assertOpen();
      if (typeof instanceId !== 'string' || instanceId.trim().length === 0) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'recover 需要有效的 instanceId。');
      }
      const nextInstanceId = instanceId.trim();
      const ts = ctx.clock();

      const result = ctx.withTx(() => {
        // 仅把旧实例在途 Run 置 unknown/handle_lost 并登记 pendingWakes；绝不释放 writer_run_id / owner_case_id / session_key / memory_key / released_at
        const orphaned = stmtOrphanedRuns.all(nextInstanceId);
        const wakesByCase = new Map();
        for (const r of orphaned) {
          stmtMarkRunLost.run(ts, ts, r.id);
          if (!wakesByCase.has(r.case_id)) wakesByCase.set(r.case_id, []);
          wakesByCase.get(r.case_id).push({
            waitId: r.id,
            runId: r.id,
            status: 'unknown',
            endedAt: ts,
          });
        }
        for (const [cid, wakes] of wakesByCase.entries()) {
          const caseRow = stmtCaseById.get(cid);
          if (!caseRow) continue;
          let cfg = parseStoredJson(caseRow.config_json, 'cases.config_json');
          for (const w of wakes) {
            cfg = upsertPendingWakeInConfig(cfg, w);
          }
          stmtUpdateCaseConfig.run(JSON.stringify(cfg), ts, cid);
        }
        // 扫描旧实例遗留的 pending === true 停止预占控制帖，原地收口为诚实终态 unknown 回执（绝不重执行停止）
        const pendingStopRows = stmtPendingStopControls.all();
        const recoveredStopRequestIds = [];
        for (const row of pendingStopRows) {
          const curReceipt = parseStoredJson(row.receipt_json, 'posts.receipt_json');
          if (!isPlainObject(curReceipt) || curReceipt.pending !== true) continue;
          const payloadObj = parseStoredJson(row.payload_json, 'posts.payload_json');
          if ((payloadObj.action ?? curReceipt.action ?? null) !== 'stop') continue;
          const target = payloadObj.target === 'run' || (!payloadObj.target && curReceipt.runId)
            ? 'run'
            : (payloadObj.target === 'case' ? 'case' : null);
          const nextReceipt = {
            ...curReceipt,
            ok: true,
            pending: false,
            recovered: true,
            status: 'unknown',
            reason: 'sidecar_restarted_during_stop',
            unresolved: true,
            requestId: row.request_id ?? curReceipt.requestId ?? null,
            caseId: curReceipt.caseId ?? row.case_id,
            segment: curReceipt.segment ?? row.segment,
            ...(target ? { target } : {}),
            ...(payloadObj.runId ? { runId: payloadObj.runId } : (curReceipt.runId ? { runId: curReceipt.runId } : {})),
          };
          stmtUpdatePostReceipt.run(JSON.stringify(nextReceipt), row.id);
          if (nextReceipt.requestId) recoveredStopRequestIds.push(nextReceipt.requestId);
        }
        return {
          instanceId: nextInstanceId,
          recoveredRunCount: orphaned.length,
          recoveredRunIds: orphaned.map((r) => r.id),
          recoveredStopCount: recoveredStopRequestIds.length,
          recoveredStopRequestIds,
        };
      });
      ctx.setActiveInstanceId(nextInstanceId);
      return result;
    },

    ...queriesDomain.methods,

    clearPendingWake({ caseId, waitId } = {}) {
      ctx.assertOpen();
      if (typeof caseId !== 'string' || !caseId.trim() || typeof waitId !== 'string' || !waitId.trim()) {
        return false;
      }
      const ts = ctx.clock();
      return ctx.withTx(() => {
        const row = stmtCaseById.get(caseId.trim());
        if (!row) return false;
        const cfg = parseStoredJson(row.config_json, 'cases.config_json');
        const prev = normalizePendingWakesArray(cfg.pendingWakes);
        const next = prev.filter((item) => item.waitId !== waitId.trim());
        if (next.length === prev.length) return false;
        if (next.length === 0) delete cfg.pendingWakes;
        else cfg.pendingWakes = next;
        stmtUpdateCaseConfig.run(JSON.stringify(cfg), ts, row.id);
        return true;
      });
    },
  };
}
