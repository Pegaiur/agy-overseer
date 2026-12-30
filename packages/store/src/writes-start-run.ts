// packages/store/src/writes-start-run.ts — 单事务 startCase 与 Run 生命周期状态迁移

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  MAX_CASE_RUNS,
  isActiveRunStatus,
  isLegacyCompatibleCanonicalIntent,
  mergeRunLiveness,
  sanitizeRunLiveness,
  type CaseMemberSpec,
  type RunAccess,
  type RunLiveness,
  type SendState,
  type StoreStartCasePortInput,
  type StoreStartCasePortResult,
  type WorkspaceKind,
} from '@ovsr/protocol';
import { foldFrozenCwdKey, type RealpathResolver } from '@ovsr/platform';
import {
  mergePatchObject,
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { acquireWorkspaceWriteLock, assertWriteLockAvailable } from './workspace-locks.ts';
import {
  preResolveWorkspaceAliasesRead,
  resolveExpectedLockedCheckoutInTx,
  resolveStoredFrozenCwdInTx,
} from './workspace-lookup.ts';
import {
  checkSessionAndMemoryConflicts,
  normalizeMemoryResourceKey,
  normalizeSessionResourceKey,
} from './session-keys.ts';
import { cleanPendingThreadOnRealBind, syncRunBindingColumns } from './binding-sync.ts';
import {
  ensureWorkspaceRow,
  insertRunRow,
  stripDeliveredBindingKeys,
} from './writes-primitives.ts';

export interface StartCaseInput extends StoreStartCasePortInput {
  readonly caseId?: string;
  readonly runId?: string;
  readonly workspaceKind?: WorkspaceKind;
  readonly baseCommit?: string | null;
  readonly member?: CaseMemberSpec;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
  readonly resolveReal?: RealpathResolver;
  readonly now?: string;
}

interface ExistingControlPostRow {
  readonly id: number;
  readonly case_id: string;
  readonly payload_json: string;
  readonly receipt_json: string;
}

interface RunLifecycleRow {
  readonly id: string;
  readonly case_id: string;
  readonly member_id: string;
  readonly adapter: string;
  readonly instance_id: string;
  readonly status: string;
  readonly send_state: SendState;
  readonly started_at: string | null;
  readonly turn_id: string | null;
  readonly activity_text: string | null;
  readonly input_json: string;
  readonly binding_json: string;
  readonly execution_json: string;
  readonly result_json: string | null;
  readonly session_key: string | null;
  readonly memory_key: string | null;
}

export const MAX_STORE_ACTIVITY_TEXT_CHARS = 256;
const MAX_STORE_TOOL_EVENTS = 64;
const DEFAULT_START_ACTIVITY_TEXTS: ReadonlySet<string> = new Set([
  'prompt_sent',
  'turn_started',
  'starting',
]);

function normalizeStoreActivityText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length <= MAX_STORE_ACTIVITY_TEXT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_STORE_ACTIVITY_TEXT_CHARS - 1)}…`;
}

function sanitizeStoreToolEvents(
  events: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  const sliced = events.length > MAX_STORE_TOOL_EVENTS
    ? events.slice(events.length - MAX_STORE_TOOL_EVENTS)
    : events;
  return sliced.map((ev) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(ev)) {
      if (typeof v === 'string') {
        const cleaned = v.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').trim();
        out[k] = cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
      } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
        out[k] = v;
      }
    }
    return out;
  });
}

/**
 * 单事务 BEGIN IMMEDIATE 启动 single Case：
 * - 事务内再核 request_id 幂等（canonicalIntent + 折叠 frozenCwd）；
 * - 最小写入 1 Case + 1 control(start) + 1 Run（按需登记 workspaces）；
 * - 写锁精确 WHERE 原子加锁 + 重叠检出（含 gitState=unknown 祖先重叠）冲突检测报 BUSY/workspace_busy；
 * - 检测 session_key / memory_key 互斥报 BUSY；扣减 remaining_runs。
 */
export function startCaseTx(
  db: SqliteDatabaseLike,
  input: StartCaseInput,
): StoreStartCasePortResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const instanceId = requireNonEmptyString(input.instanceId, 'instanceId');
  const projectId = requireNonEmptyString(input.projectId, 'projectId');
  const projectRoot = requireNonEmptyString(input.projectRoot, 'projectRoot');
  const foldedCwd = foldFrozenCwdKey(
    requireNonEmptyString(input.frozenCwd, 'frozenCwd'),
    process.platform,
    input.resolveReal,
  );
  const targetSourceRoot =
    typeof input.workspaceLifecycleExtra?.['sourceCheckoutRoot'] === 'string'
      ? input.workspaceLifecycleExtra['sourceCheckoutRoot']
      : input.workspaceKind === 'worktree'
        ? projectRoot
        : undefined;
  const preResolved = preResolveWorkspaceAliasesRead(db, {
    requestId,
    targetWorkspace: input.workspace,
    targetSourceCheckoutRoot: targetSourceRoot,
    resolveReal: input.resolveReal,
  });
  const now = input.now ?? new Date().toISOString();

  return runImmediateTransaction(db, () => {
    // 1. 事务内幂等校验（canonicalIntent + 事务外预解析 frozenCwd，兼容旧无 ephemeralTriState 帖，零 fs.* I/O）
    const existingPost = db
      .prepare(`SELECT id, case_id, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as ExistingControlPostRow | undefined;

    if (existingPost) {
      const storedPayload = parseJsonObject(existingPost.payload_json);
      const storedIntent =
        typeof storedPayload['canonicalIntent'] === 'string'
          ? storedPayload['canonicalIntent']
          : '';
      const storedCwd =
        typeof storedPayload['frozenCwd'] === 'string' && storedPayload['frozenCwd']
          ? resolveStoredFrozenCwdInTx(storedPayload['frozenCwd'], preResolved)
          : '';

      const intentMatches = isLegacyCompatibleCanonicalIntent(
        storedIntent,
        input.canonicalIntent,
      );
      if (intentMatches && storedCwd === foldedCwd && storedPayload['action'] === 'start') {
        const receipt = parseJsonObject(existingPost.receipt_json);
        return {
          accepted: true,
          requestId,
          caseId: String(receipt['caseId'] ?? existingPost.case_id),
          runId: String(receipt['runId'] ?? ''),
          segment: Number(receipt['segment'] ?? 1),
          revision: Number(receipt['revision'] ?? 1),
          waitId: String(receipt['waitId'] ?? `${existingPost.case_id}.s1`),
          replayed: true,
        };
      }

      throw new ContractError(
        ERROR_CODES.REQUEST_CONFLICT,
        `request_id=${requestId} 已存在但意图或工作目录不一致。`,
        {
          reason: 'idempotency_mismatch',
          details: { requestId, existingCaseId: existingPost.case_id },
        },
      );
    }

    const maxRuns = input.maxRuns ?? 1;
    if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_CASE_RUNS) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `maxRuns 必须为 1–${MAX_CASE_RUNS} 之间的正整数。`,
        { reason: 'invalid_max_runs' },
      );
    }

    // 2. session_key / memory_key 归一化（空串/纯空白转 null，裸键转 codex-thread:<id>）与双键/跨案互斥检测
    const caseId = input.caseId ?? `case-${crypto.randomUUID()}`;
    const runId = input.runId ?? `run-${crypto.randomUUID()}`;
    const access: RunAccess = input.access;
    const sessionKey = normalizeSessionResourceKey(input.sessionKey, input.adapter);
    const memoryKey = normalizeMemoryResourceKey(input.memoryKey);
    const pendingThreadId =
      typeof input.threadId === 'string' && input.threadId.trim().length > 0
        ? input.threadId.trim()
        : null;
    const snapWorkerInstanceId =
      typeof input.executionSnapshot?.['workerInstanceId'] === 'string' &&
      input.executionSnapshot['workerInstanceId'].trim().length > 0
        ? input.executionSnapshot['workerInstanceId'].trim()
        : null;
    checkSessionAndMemoryConflicts(
      db,
      [
        {
          adapter: input.adapter,
          ...(snapWorkerInstanceId ? { workerInstanceId: snapWorkerInstanceId } : {}),
          sessionKey,
          pendingThreadId,
          memoryKey,
        },
      ],
      { currentCaseId: caseId },
    );

    // 3. 登记/核验 workspace 与写锁冲突（零事务内 I/O；含冻结 t0 快照与预解析别名重叠检测，严禁静默建树）
    const workspaceRow = ensureWorkspaceRow(db, {
      workspace: input.workspace,
      workspaceKind: input.workspaceKind,
      baseCommit: input.baseCommit,
      lifecycleExtra: input.workspaceLifecycleExtra,
      preResolved,
      now,
    });
    const targetSnap = preResolved.targetSnapshot;
    if (access === 'write') {
      assertWriteLockAvailable(
        db,
        caseId,
        {
          workspaceId: workspaceRow.id,
          checkoutKey: input.workspace.checkoutKey,
          checkoutRoot: input.workspace.checkoutRoot,
          gitProbeAnchor: input.workspace.gitProbeAnchor,
          ...(targetSnap
            ? {
                physicalCheckoutRoot: targetSnap.lockedPhysicalCheckoutRoot,
                physicalCheckoutKey: targetSnap.lockedPhysicalCheckoutKey,
                ...(targetSnap.lockedPhysicalAnchor
                  ? { physicalAnchor: targetSnap.lockedPhysicalAnchor }
                  : {}),
              }
            : {}),
        },
        preResolved,
      );
    }

    // 4. 最小写入 1 Case + 1 control(start) + 1 Run
    const inp = input.inputPayload ?? {};
    const optInpStr = (key: string): string | undefined =>
      typeof inp[key] === 'string' && (inp[key] as string).trim().length > 0
        ? (inp[key] as string).trim()
        : undefined;
    const baseMember: CaseMemberSpec = input.member ?? {
      id: 'm1',
      role: 'worker',
      adapter: input.adapter,
      purpose: input.purpose,
      access,
      inlinePeer: false,
    };
    const memberExplicitMemKey =
      input.explicitMemoryKey !== undefined
        ? normalizeMemoryResourceKey(input.explicitMemoryKey)
        : memoryKey && !memoryKey.startsWith('hermes:')
          ? memoryKey
          : null;
    const snapObj = input.executionSnapshot;
    const effectiveWorkerId =
      input.workerId ??
      (typeof snapObj?.['workerId'] === 'string' ? (snapObj['workerId'] as string) : undefined) ??
      optInpStr('workerId');
    const effectiveMemScope =
      input.memoryScope !== undefined
        ? input.memoryScope
        : typeof snapObj?.['memoryScope'] === 'string'
          ? (snapObj['memoryScope'] as string)
          : optInpStr('memoryScope');
    const effectiveHermesHome = input.hermesHome ?? optInpStr('hermesHome');
    const memberRecord: Record<string, unknown> = {
      ...baseMember,
      ...(effectiveWorkerId ? { workerId: effectiveWorkerId } : {}),
      ...(effectiveMemScope !== undefined ? { memoryScope: effectiveMemScope } : {}),
      ...(effectiveHermesHome ? { hermesHome: effectiveHermesHome } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(memberExplicitMemKey ? { memoryKey: memberExplicitMemKey } : {}),
      ...(optInpStr('model') ? { model: optInpStr('model') } : {}),
      ...(optInpStr('thoughtLevel') ? { thoughtLevel: optInpStr('thoughtLevel') } : {}),
      ...(optInpStr('mode') ? { mode: optInpStr('mode') } : {}),
      ...(optInpStr('ephemeralTriState') ? { ephemeralTriState: optInpStr('ephemeralTriState') } : {}),
      ...(optInpStr('resumeSessionId') ? { resumeSessionId: optInpStr('resumeSessionId') } : {}),
      ...(optInpStr('sessionId') ? { sessionId: optInpStr('sessionId') } : {}),
      ...(typeof inp['keepSessionDir'] === 'boolean' ? { keepSessionDir: inp['keepSessionDir'] } : {}),
    };

    const config = {
      maxRuns,
      maxReworks: 0,
      pendingWakes: [],
      caseCwd: input.workspace.cwd,
      caseCwdRel: input.workspace.cwdRel,
      ...(optInpStr('workspaceMode') ? { workspaceMode: optInpStr('workspaceMode') } : {}),
      ...(input.codexDefaultEphemeral === true ? { codexDefaultEphemeral: true } : {}),
      ...(typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
      ...(pendingThreadId ? { threadId: pendingThreadId } : {}),
      ...(optInpStr('sourceRunId') ? { sourceRunId: optInpStr('sourceRunId') } : {}),
      ...(optInpStr('sourceMode') ? { sourceMode: optInpStr('sourceMode') } : {}),
      ...(input.sources && input.sources.length > 0 ? { sources: [...input.sources] } : {}),
      ...(input.resolvedSources && input.resolvedSources.length > 0
        ? { resolvedSources: [...input.resolvedSources] }
        : {}),
      ...(input.entryPaths && input.entryPaths.length > 0
        ? { entryPaths: [...input.entryPaths] }
        : {}),
      ...(input.imagePaths && input.imagePaths.length > 0
        ? { imagePaths: [...input.imagePaths] }
        : {}),
      ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
      ...(input.executionSnapshot
        ? { memberExecutionSnapshots: { [baseMember.id]: input.executionSnapshot } }
        : {}),
    };

    const remainingRuns = Math.max(0, maxRuns - 1);

    db.prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief,
         actor_subject, conversation_id, config_json, members_json,
         state, reason, revision, segment, remaining_runs,
         return_holds_json, current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, 'single', ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 1, 1, ?, '{}', 0, 0, ?, ?, NULL)`,
    ).run(
      caseId,
      projectId,
      projectRoot,
      input.title,
      input.brief,
      input.actorSubject ?? null,
      input.conversationId ?? null,
      JSON.stringify(config),
      JSON.stringify([memberRecord]),
      remainingRuns,
      now,
      now,
    );

    const waitId = `${caseId}.s1`;
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      runId,
      segment: 1,
      revision: 1,
      waitId,
    };

    const controlPayload = {
      action: 'start',
      template: 'single',
      ephemeralTriState: true,
      canonicalIntent: input.canonicalIntent,
      frozenCwd: foldedCwd,
      ...(input.controlIntentMeta ? { intent: input.controlIntentMeta } : {}),
    };

    const postInsert = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, 1, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(caseId, requestId, JSON.stringify(controlPayload), JSON.stringify(receipt), now);

    const triggerPostId = Number(postInsert.lastInsertRowid);
    const initialExecution = input.executionSnapshot ? JSON.stringify(input.executionSnapshot) : '{}';
    const initialBinding = pendingThreadId
      ? JSON.stringify({ pendingThreadId })
      : '{}';

    const expectedLockedCheckout = resolveExpectedLockedCheckoutInTx({
      workspaceRow,
      workspaceKind: input.workspaceKind ?? 'direct',
      currentCaseId: caseId,
      preResolved,
      preferTargetSnapshot: true,
    });

    insertRunRow(db, {
      id: runId,
      caseId,
      segment: 1,
      triggerPostId,
      memberId: baseMember.id,
      workspaceId: workspaceRow.id,
      adapter: input.adapter,
      purpose: input.purpose,
      access,
      instanceId,
      inputJson: JSON.stringify({
        ...(input.inputPayload ?? { brief: input.brief }),
        expectedLockedCheckout,
      }),
      executionJson: initialExecution,
      bindingJson: initialBinding,
      sessionKey,
      memoryKey,
      now,
    });

    // 5. 写锁精确原子更新校验并持久化 t0 lockedPhysical*（同事务步骤 3 已完成全表重叠预检，此处跳过重复扫描；竞争失败仍复查）
    if (access === 'write') {
      acquireWorkspaceWriteLock(db, {
        workspaceId: workspaceRow.id,
        caseId,
        runId,
        now,
        workspace: input.workspace,
        preResolved,
        lockSnapshot: targetSnap,
        skipPrecheck: true,
      });
    }

    return {
      ...receipt,
      replayed: false,
    };
  });
}

function loadActiveOwnedRun(
  db: SqliteDatabaseLike,
  runId: string,
  instanceId: string,
): RunLifecycleRow {
  const row = db
    .prepare(
      `SELECT id, case_id, member_id, adapter, instance_id, status, send_state, started_at,
              turn_id, activity_text, input_json, binding_json, execution_json, result_json, session_key, memory_key
       FROM runs WHERE id = ?`,
    )
    .get(runId) as RunLifecycleRow | undefined;

  if (!row) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`);
  }
  if (row.instance_id !== instanceId) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `运行 ${runId} 归属实例 ${row.instance_id}，拒绝旧/异实例 ${instanceId} 回调。`,
      { reason: 'stale_instance', details: { runId, expectedInstanceId: row.instance_id, instanceId } },
    );
  }
  if (!isActiveRunStatus(row.status)) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `运行 ${runId} 已处于终态 ${row.status}，拒绝普通生命周期迁移。`,
      { reason: 'run_already_terminal', details: { runId, status: row.status } },
    );
  }
  return row;
}

export function reserveKeysTx(
  db: SqliteDatabaseLike,
  input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly sessionKey?: string | null;
    readonly replaceSessionKey?: boolean;
    readonly memoryKey?: string | null;
    readonly pendingThreadId?: string | null;
    readonly workerInstanceId?: string | null;
    readonly bindingPatch?: Readonly<Record<string, unknown>>;
    readonly now?: string;
  },
): void {
  const now = input.now ?? new Date().toISOString();
  runImmediateTransaction(db, () => {
    const row = loadActiveOwnedRun(db, input.runId, input.instanceId);
    const sessionKey = normalizeSessionResourceKey(input.sessionKey, row.adapter);
    const memoryKey = normalizeMemoryResourceKey(input.memoryKey);
    const pendingThreadId =
      typeof input.pendingThreadId === 'string' && input.pendingThreadId.trim().length > 0
        ? input.pendingThreadId.trim()
        : null;
    const rowExecWorkerId = parseJsonObject(row.execution_json)['workerInstanceId'];
    const effectiveWorkerInstanceId =
      typeof input.workerInstanceId === 'string' && input.workerInstanceId.trim().length > 0
        ? input.workerInstanceId.trim()
        : typeof rowExecWorkerId === 'string' && rowExecWorkerId.trim().length > 0
          ? rowExecWorkerId.trim()
          : null;
    checkSessionAndMemoryConflicts(
      db,
      [
        {
          adapter: row.adapter,
          memberId: row.member_id,
          workerInstanceId: effectiveWorkerInstanceId,
          sessionKey,
          pendingThreadId,
          memoryKey,
        },
      ],
      { currentCaseId: row.case_id, excludeRunId: row.id },
    );

    const nextSessionKey = input.replaceSessionKey ? sessionKey : (sessionKey ?? row.session_key);
    const nextMemoryKey = memoryKey ?? row.memory_key;
    const sanitizedPatch = stripDeliveredBindingKeys(input.bindingPatch);
    const nextBinding = sanitizedPatch
      ? mergePatchObject(parseJsonObject(row.binding_json), sanitizedPatch)
      : parseJsonObject(row.binding_json);
    if (pendingThreadId) {
      nextBinding['pendingThreadId'] = pendingThreadId;
    } else if (input.pendingThreadId === null) {
      delete nextBinding['pendingThreadId'];
    }

    db.prepare(
      `UPDATE runs
       SET session_key = ?,
           memory_key = ?,
           binding_json = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextSessionKey, nextMemoryKey, JSON.stringify(nextBinding), now, row.id);
  });
}

/**
 * 供 onBound 阶段写入基础会话绑定（如 geminiDir/keepSessionDir/sessionKey/threadId）：
 * 严禁修改 send_state，严禁写入 delivered* 投递元数据；真实绑定 threadId 后自动清除 pendingThreadId。
 */
export function updateRunBindingTx(
  db: SqliteDatabaseLike,
  input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding: Readonly<Record<string, unknown>>;
    readonly now?: string;
  },
): void {
  const now = input.now ?? new Date().toISOString();
  runImmediateTransaction(db, () => {
    const row = loadActiveOwnedRun(db, input.runId, input.instanceId);
    const sanitized = stripDeliveredBindingKeys(input.binding);
    const mergedBinding = cleanPendingThreadOnRealBind(
      mergePatchObject(parseJsonObject(row.binding_json), sanitized),
      sanitized,
    );
    const synced = syncRunBindingColumns(db, row, mergedBinding);
    db.prepare(
      `UPDATE runs
       SET binding_json = ?,
           execution_json = ?,
           session_key = ?,
           turn_id = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      JSON.stringify(mergedBinding),
      synced.executionJson,
      synced.sessionKey,
      synced.turnId,
      now,
      row.id,
    );
  });
}

export function markBeforeSendTx(
  db: SqliteDatabaseLike,
  input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly now?: string;
  },
): { readonly sendState: SendState } {
  const now = input.now ?? new Date().toISOString();
  return runImmediateTransaction(db, () => {
    const row = loadActiveOwnedRun(db, input.runId, input.instanceId);
    const sanitizedBinding = stripDeliveredBindingKeys(input.binding);
    const mergedBinding = cleanPendingThreadOnRealBind(
      mergePatchObject(parseJsonObject(row.binding_json), sanitizedBinding),
      sanitizedBinding,
    );
    const synced = syncRunBindingColumns(db, row, mergedBinding, {
      explicitTurnId: input.turnId,
    });
    const hasBinding =
      Object.values(mergedBinding).some((v) => v !== null && v !== undefined && v !== '') ||
      Boolean(synced.turnId);
    const nextSendState: SendState =
      row.send_state === 'bound' || hasBinding ? 'bound' : 'sending';

    db.prepare(
      `UPDATE runs
       SET send_state = ?,
           binding_json = ?,
           execution_json = ?,
           session_key = ?,
           turn_id = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextSendState,
      JSON.stringify(mergedBinding),
      synced.executionJson,
      synced.sessionKey,
      synced.turnId,
      now,
      row.id,
    );

    return { sendState: nextSendState };
  });
}

export function markStartedTx(
  db: SqliteDatabaseLike,
  input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string;
    readonly execution?: Readonly<Record<string, unknown>>;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly now?: string;
  },
): void {
  const now = input.now ?? new Date().toISOString();
  runImmediateTransaction(db, () => {
    const row = loadActiveOwnedRun(db, input.runId, input.instanceId);
    const nextStatus = row.status === 'stopping' ? 'stopping' : 'running';
    const nextStartedAt = row.started_at ?? now;
    const mergedBinding = input.binding
      ? cleanPendingThreadOnRealBind(
          mergePatchObject(parseJsonObject(row.binding_json), input.binding),
          input.binding,
        )
      : parseJsonObject(row.binding_json);
    const synced = syncRunBindingColumns(db, row, mergedBinding, {
      explicitExecution: input.execution,
      explicitTurnId: input.turnId,
    });

    // 启动期防倒覆盖：仅当 activity_text 为空或初始默认态时才填入默认 prompt_sent/turn_started，严禁覆写启动前已到达的真实活动
    const existingActivity =
      typeof row.activity_text === 'string' ? row.activity_text.trim() : '';
    const isExistingInitial =
      existingActivity.length === 0 || DEFAULT_START_ACTIVITY_TEXTS.has(existingActivity);
    const incomingActivity = normalizeStoreActivityText(input.activityText);
    const isIncomingDefault =
      incomingActivity !== null && DEFAULT_START_ACTIVITY_TEXTS.has(incomingActivity);
    const nextActivityText =
      incomingActivity === null
        ? row.activity_text
        : isIncomingDefault && !isExistingInitial
          ? row.activity_text
          : incomingActivity;

    db.prepare(
      `UPDATE runs
       SET status = ?,
           started_at = ?,
           activity_text = ?,
           execution_json = ?,
           binding_json = ?,
           session_key = ?,
           turn_id = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextStatus,
      nextStartedAt,
      nextActivityText,
      synced.executionJson,
      JSON.stringify(mergedBinding),
      synced.sessionKey,
      synced.turnId,
      now,
      row.id,
    );
  });
}

/** 单事务运行期活动落盘（强校验 instance_id 与活跃态，裁剪 activity_text <= 256 字符并按需合并 result_json.toolEvents 与白名单 liveness）。 */
export function recordRunActivityTx(
  db: SqliteDatabaseLike,
  input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string | null;
    readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
    readonly liveness?: RunLiveness;
    readonly now?: string;
  },
): void {
  const now = input.now ?? new Date().toISOString();
  runImmediateTransaction(db, () => {
    const row = loadActiveOwnedRun(db, input.runId, input.instanceId);
    const normalizedText =
      input.activityText !== undefined ? normalizeStoreActivityText(input.activityText) : null;
    const nextActivityText = normalizedText ?? row.activity_text;
    const sanitizedLiveness =
      input.liveness !== undefined ? sanitizeRunLiveness(input.liveness) : undefined;
    let nextResultJson = row.result_json;
    if (input.toolEvents !== undefined || sanitizedLiveness !== undefined) {
      const existingResult = parseJsonObject(row.result_json);
      const mergedLiveness =
        sanitizedLiveness !== undefined
          ? mergeRunLiveness(existingResult['liveness'], sanitizedLiveness)
          : undefined;
      const mergedResult = mergePatchObject(existingResult, {
        ...(input.toolEvents !== undefined
          ? { toolEvents: sanitizeStoreToolEvents(input.toolEvents) }
          : {}),
        ...(mergedLiveness !== undefined ? { liveness: mergedLiveness } : {}),
      });
      nextResultJson = JSON.stringify(mergedResult);
    }

    db.prepare(
      `UPDATE runs
       SET activity_text = ?,
           result_json = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextActivityText, nextResultJson, now, row.id);
  });
}

export function markStoppingTx(
  db: SqliteDatabaseLike,
  input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly reason?: string;
    readonly now?: string;
  },
): void {
  const now = input.now ?? new Date().toISOString();
  runImmediateTransaction(db, () => {
    const row = loadActiveOwnedRun(db, input.runId, input.instanceId);
    db.prepare(
      `UPDATE runs
       SET status = 'stopping',
           reason = COALESCE(?, reason),
           updated_at = ?
       WHERE id = ?`,
    ).run(input.reason ?? null, now, row.id);
  });
}
