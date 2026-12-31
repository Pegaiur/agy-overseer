// packages/store/src/writes-worker-lease.ts — V6 Worker 物理占用扫描与 0..1 租约原子原语

import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  isActiveRunStatus,
  parseV6WorkerConfig,
  resolveEphemeralTriState,
  serializeSourcesForCanonicalIntent,
  type CaseState,
  type NormalizedCaseSourceInput,
  type RunAccess,
  type V6WorkerConfig,
  type WorkspaceDispatchMode,
  type WorkspaceKind,
} from '@ovsr/protocol';
import { resolveHermesMemoryKey } from '@ovsr/platform';
import {
  parseJsonArray,
  parseJsonObject,
  type SqliteDatabaseLike,
} from './db-types.ts';
import {
  resolveStoredFrozenCwdInTx,
  type MatchedWorkspaceRow,
  type PreResolvedWorkspaceAliases,
} from './workspace-lookup.ts';

export interface V6WorkerRow {
  readonly id: string;
  readonly project_id: string;
  readonly project_root: string;
  readonly title: string;
  readonly brief: string;
  readonly state: CaseState;
  readonly reason: string | null;
  readonly revision: number;
  readonly segment: number;
  readonly config_json: string;
  readonly members_json: string;
  readonly config: Record<string, unknown>;
  readonly v6: V6WorkerConfig;
}

export interface WorkerUnreleasedScan {
  readonly activeRunIds: readonly string[];
  readonly unresolvedRunIds: readonly string[];
  readonly conflictingCaseIds: readonly string[];
}

export interface AcquiredWorkerLeaseInfo {
  readonly workerId: string;
  readonly profile: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly threadId?: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly explicitMemoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
}

function dedupeStrings(items: readonly (string | null | undefined)[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string' || item.trim().length === 0) continue;
    const trimmed = item.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return Object.freeze(out);
}

function extractExplicitIntentMemoryKey(params: {
  readonly adapter?: string;
  readonly explicitMemoryKey?: string | null;
  readonly memoryKey?: string | null;
}): string | undefined {
  if (typeof params.explicitMemoryKey === 'string' && params.explicitMemoryKey.trim().length > 0) {
    return params.explicitMemoryKey.trim();
  }
  if (
    params.explicitMemoryKey === undefined &&
    params.adapter !== 'hermes-acp' &&
    typeof params.memoryKey === 'string' &&
    params.memoryKey.trim().length > 0
  ) {
    return params.memoryKey.trim();
  }
  return undefined;
}

function extractWorkerPayloadIntentFields(input: {
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
}): {
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
} {
  const optTrim = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
  const payload = input.inputPayload;
  const sourceRunId = optTrim(input.sourceRunId) ?? optTrim(payload?.['sourceRunId']);
  const rawSourceMode = input.sourceMode ?? payload?.['sourceMode'];
  const sourceMode =
    rawSourceMode === 'default' || rawSourceMode === 'changes' ? rawSourceMode : undefined;
  const resumeSessionId = optTrim(input.resumeSessionId) ?? optTrim(payload?.['resumeSessionId']);
  const sessionId = optTrim(input.sessionId) ?? optTrim(payload?.['sessionId']);
  const keepSessionDir =
    typeof input.keepSessionDir === 'boolean'
      ? input.keepSessionDir
      : typeof payload?.['keepSessionDir'] === 'boolean'
        ? (payload['keepSessionDir'] as boolean)
        : undefined;
  return {
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceMode ? { sourceMode } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(keepSessionDir !== undefined ? { keepSessionDir } : {}),
  };
}

/** 调用方显式传入的槽位可覆盖字段快照（与槽位派生生效值解耦，防止省略显式覆盖绕过幂等冲突或 inlinePeer 交集误判冲突）。 */
export interface SlotCallerOverrides {
  readonly adapter?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly inlinePeer?: boolean;
  readonly memoryScope?: string | null;
}

/** 构造新建 Worker dispatch 幂等意图指纹（纳入全部执行影响字段，严禁将随机派生默认 memoryKey 写入幂等指纹）。 */
export function buildCreateWorkerDispatchIntent(input: {
  readonly profile: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly keep: boolean;
  readonly brief: string;
  readonly workspaceMode?: WorkspaceDispatchMode;
  readonly workspaceKind?: WorkspaceKind;
  readonly workspaceCwdRel?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly sessionKey?: string | null;
  readonly memoryKey?: string | null;
  readonly explicitMemoryKey?: string | null;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
  readonly callerOverrides?: SlotCallerOverrides;
}): string {
  const threadId = typeof input.threadId === 'string' && input.threadId.trim().length > 0 ? input.threadId.trim() : undefined;
  const intentMemoryKey = extractExplicitIntentMemoryKey({
    adapter: input.adapter,
    explicitMemoryKey: input.explicitMemoryKey,
    memoryKey: input.memoryKey,
  });
  const effectiveWsMode = input.workspaceMode ?? input.workspaceKind ?? 'direct';
  const payloadFields = extractWorkerPayloadIntentFields(input);
  return canonicalIntent({
    action: 'dispatch',
    mode: 'create',
    profile: input.profile,
    adapter: input.adapter,
    purpose: input.purpose,
    access: input.access,
    keep: input.keep,
    brief: input.brief,
    workspaceKind: input.workspaceKind ?? 'direct',
    ...(effectiveWsMode !== (input.workspaceKind ?? 'direct') ? { workspaceMode: effectiveWsMode } : {}),
    ...(input.workspaceCwdRel ? { workspaceCwdRel: input.workspaceCwdRel } : {}),
    ephemeralTriState: resolveEphemeralTriState({ ephemeral: input.ephemeral }),
    ...(input.model ? { model: input.model } : {}),
    ...(input.thoughtLevel ? { thoughtLevel: input.thoughtLevel } : {}),
    ...(input.mode !== undefined ? { modeValue: input.mode } : {}),
    ...(threadId ? { threadId } : {}),
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
    ...(intentMemoryKey ? { explicitMemoryKey: intentMemoryKey } : {}),
    ...(input.memoryScope !== undefined ? { memoryScope: input.memoryScope } : {}),
    ...(input.hermesHome ? { hermesHome: input.hermesHome } : {}),
    ...(input.entryPaths && input.entryPaths.length > 0 ? { entryPaths: [...input.entryPaths] } : {}),
    ...(input.imagePaths && input.imagePaths.length > 0 ? { imagePaths: [...input.imagePaths] } : {}),
    ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
    ...(input.sources && input.sources.length > 0 ? { sources: serializeSourcesForCanonicalIntent(input.sources) } : {}),
    ...(input.callerOverrides !== undefined ? { callerOverrides: input.callerOverrides } : {}),
    ...payloadFields,
  });
}

/** 构造续问 Worker dispatch 幂等意图指纹（纳入全部执行影响字段，严禁将随机派生默认 memoryKey 写入幂等指纹）。 */
export function buildContinueWorkerDispatchIntent(input: {
  readonly workerId: string;
  readonly brief: string;
  readonly workspaceKind?: WorkspaceKind;
  readonly workspaceCwdRel?: string;
  readonly keep?: boolean;
  readonly access?: RunAccess;
  readonly purpose?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly threadId?: string;
  readonly sessionKey?: string | null;
  readonly memoryKey?: string | null;
  readonly explicitMemoryKey?: string | null;
  readonly memoryScope?: string | null;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
}): string {
  const threadId = typeof input.threadId === 'string' && input.threadId.trim().length > 0 ? input.threadId.trim() : undefined;
  const intentMemoryKey = extractExplicitIntentMemoryKey({
    explicitMemoryKey: input.explicitMemoryKey,
    memoryKey: input.memoryKey,
  });
  const payloadFields = extractWorkerPayloadIntentFields(input);
  return canonicalIntent({
    action: 'dispatch',
    mode: 'continue',
    workerId: input.workerId,
    brief: input.brief,
    workspaceKind: input.workspaceKind ?? 'direct',
    ...(input.workspaceCwdRel ? { workspaceCwdRel: input.workspaceCwdRel } : {}),
    ...(typeof input.keep === 'boolean' ? { keep: input.keep } : {}),
    ...(input.access !== undefined ? { access: input.access } : {}),
    ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.thoughtLevel ? { thoughtLevel: input.thoughtLevel } : {}),
    ...(input.mode !== undefined ? { modeValue: input.mode } : {}),
    ...(threadId ? { threadId } : {}),
    ...(input.sessionKey !== undefined ? { sessionKey: input.sessionKey } : {}),
    ...(intentMemoryKey ? { explicitMemoryKey: intentMemoryKey } : {}),
    ...(input.memoryScope !== undefined ? { memoryScope: input.memoryScope } : {}),
    ...(input.entryPaths && input.entryPaths.length > 0 ? { entryPaths: [...input.entryPaths] } : {}),
    ...(input.imagePaths && input.imagePaths.length > 0 ? { imagePaths: [...input.imagePaths] } : {}),
    ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
    ...(input.sources && input.sources.length > 0 ? { sources: serializeSourcesForCanonicalIntent(input.sources) } : {}),
    ...payloadFields,
  });
}

/** 合并本轮显式 model / thoughtLevel / mode 覆盖至 Worker 本轮冻结执行快照（不污染冻结 Worker 基线）。 */
export function mergeWorkerTurnExecutionSnapshot(
  baseSnap: Readonly<Record<string, unknown>> | undefined,
  overrides: {
    readonly model?: string;
    readonly thoughtLevel?: string;
    readonly mode?: string | null;
  },
): Readonly<Record<string, unknown>> | undefined {
  if (!baseSnap && !overrides.model && !overrides.thoughtLevel && overrides.mode === undefined) {
    return undefined;
  }
  return {
    ...(baseSnap ?? {}),
    ...(overrides.model ? { model: overrides.model } : {}),
    ...(overrides.thoughtLevel ? { thoughtLevel: overrides.thoughtLevel } : {}),
    ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
  };
}

/** 续问事务内按冻结 workspaceId 复用原工作区行（返回完整锁与生命周期列，严禁错写 workspaceKind）。 */
export function findExistingWorkspaceRowInTx(
  db: SqliteDatabaseLike,
  workspaceId: string,
): (MatchedWorkspaceRow & { readonly kind: WorkspaceKind }) | null {
  const row = db
    .prepare(
      `SELECT id, kind, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces WHERE id = ?`,
    )
    .get(workspaceId) as (MatchedWorkspaceRow & { readonly kind: WorkspaceKind }) | undefined;
  return row ?? null;
}

/** 续问事务内解析生效 Hermes memoryKey：run 域强制按本次新 runId 计算，绝不继承首轮旧 run 域键。 */
export function resolveWorkerContinueMemoryKey(params: {
  readonly adapter: string;
  readonly workerId: string;
  readonly profile: string;
  readonly runId: string;
  readonly checkoutKey: string;
  readonly projectId: string;
  readonly cwd: string;
  readonly inputMemoryKey?: string | null;
  readonly inputExplicitMemoryKey?: string | null;
  readonly inputMemoryScope?: string | null;
  readonly configExplicitMemoryKey?: string | null;
  readonly sole: Readonly<Record<string, unknown>>;
  readonly baseSnap?: Readonly<Record<string, unknown>>;
}): { readonly memoryKey: string | null; readonly memoryScope: string | null } {
  if (params.adapter !== 'hermes-acp') {
    const raw =
      params.inputMemoryKey !== undefined
        ? params.inputMemoryKey
        : typeof params.sole['memoryKey'] === 'string'
          ? params.sole['memoryKey']
          : null;
    return { memoryKey: raw, memoryScope: null };
  }
  const memberScope =
    params.sole['memoryScope'] === null || typeof params.sole['memoryScope'] === 'string'
      ? (params.sole['memoryScope'] as string | null)
      : undefined;
  const presetScope =
    typeof params.baseSnap?.['memoryScope'] === 'string' ? (params.baseSnap['memoryScope'] as string) : null;
  const effectiveRunScope = params.inputMemoryScope !== undefined ? params.inputMemoryScope : undefined;
  const resolved = resolveHermesMemoryKey({
    runId: params.runId,
    caseId: params.workerId,
    memberId: 'm1',
    workerId: params.profile,
    checkoutKey: params.checkoutKey,
    projectId: params.projectId,
    cwd: params.cwd,
    independentBlind: false,
    runMemoryScope: effectiveRunScope,
    memberMemoryScope: memberScope,
    presetMemoryScope: presetScope,
    driverDefaultScope: 'case',
  });
  const explicit =
    typeof params.inputExplicitMemoryKey === 'string' && params.inputExplicitMemoryKey.trim().length > 0
      ? params.inputExplicitMemoryKey.trim()
      : typeof params.configExplicitMemoryKey === 'string' && params.configExplicitMemoryKey.trim().length > 0
        ? params.configExplicitMemoryKey.trim()
        : typeof params.sole['explicitMemoryKey'] === 'string' && params.sole['explicitMemoryKey'].trim().length > 0
          ? params.sole['explicitMemoryKey'].trim()
          : null;
  if (explicit) {
    return { memoryKey: explicit, memoryScope: resolved.memoryScope };
  }
  if (resolved.memoryScope === 'run') {
    return { memoryKey: resolved.memoryKey, memoryScope: 'run' };
  }
  const providedKey =
    typeof params.inputMemoryKey === 'string' && params.inputMemoryKey.trim().length > 0
      ? params.inputMemoryKey.trim()
      : null;
  return {
    memoryKey: providedKey ?? resolved.memoryKey,
    memoryScope: resolved.memoryScope,
  };
}

export interface WorkerDispatchReplayResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly workerId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly segment: number;
  readonly revision: number;
  readonly waitId: string;
  readonly keep: boolean;
  readonly replayed: true;
}

/** 检查同 requestId 的 Worker dispatch 控制帖重放（意图与冻结工作区一致则返回原回执，事务内零 fs.* I/O）。 */
export function replayWorkerDispatchIfExists(
  db: SqliteDatabaseLike,
  requestId: string,
  intentStr: string,
  foldedCwd: string,
  preResolved?: PreResolvedWorkspaceAliases,
): WorkerDispatchReplayResult | null {
  const existing = db
    .prepare(`SELECT id, case_id, payload_json, receipt_json FROM posts WHERE request_id = ?`)
    .get(requestId) as
    | { id: number; case_id: string; payload_json: string; receipt_json: string }
    | undefined;
  if (!existing) return null;

  const payload = parseJsonObject(existing.payload_json);
  const storedCwd =
    typeof payload['frozenCwd'] === 'string' && payload['frozenCwd']
      ? resolveStoredFrozenCwdInTx(payload['frozenCwd'], preResolved)
      : '';
  if (
    payload['action'] === 'dispatch' &&
    payload['canonicalIntent'] === intentStr &&
    storedCwd === foldedCwd
  ) {
    const r = parseJsonObject(existing.receipt_json);
    const wid = String(r['workerId'] ?? existing.case_id);
    const seg = Number(r['segment'] ?? 1);
    return {
      accepted: true,
      requestId,
      workerId: wid,
      caseId: wid,
      runId: String(r['runId'] ?? ''),
      segment: seg,
      revision: Number(r['revision'] ?? 1),
      waitId: String(r['waitId'] ?? `${wid}.s${seg}`),
      keep: r['keep'] === true,
      replayed: true,
    };
  }
  throw new ContractError(
    ERROR_CODES.REQUEST_CONFLICT,
    `request_id=${requestId} 已存在但 dispatch 意图不一致。`,
    { reason: 'idempotency_mismatch', details: { requestId, existingCaseId: existing.case_id } },
  );
}

/** 构造 Worker 全仓可能存在 Run 的有界 case_id 集合：[workerId, ...participatedCaseIds, leasedCaseId?, ...extraCaseIds]。 */
export function buildWorkerCandidateCaseIds(
  workerId: string,
  v6: V6WorkerConfig,
  extraCaseIds?: readonly string[],
): readonly string[] {
  return dedupeStrings([workerId, ...v6.participatedCaseIds, v6.leasedCaseId, ...(extraCaseIds ?? [])]);
}

/** 构造 V6 Worker Run 的强制 execution_json（绝不缺失 workerInstanceId，禁退落 {}）。 */
export function buildWorkerExecutionJson(
  workerInstanceId: string,
  snapshot?: Readonly<Record<string, unknown>>,
): string {
  return JSON.stringify({
    ...(snapshot ?? {}),
    workerInstanceId,
  });
}

/** 在当前事务内加载并核验 V6 Worker 行（非 V6 Worker 报 INVALID_INPUT/not_a_v6_worker）。 */
export function loadV6WorkerRowInTx(
  db: SqliteDatabaseLike,
  workerId: string,
): V6WorkerRow {
  const row = db
    .prepare(
      `SELECT id, project_id, project_root, title, brief, state, reason,
              revision, segment, config_json, members_json
       FROM cases WHERE id = ?`,
    )
    .get(workerId) as
    | {
        id: string;
        project_id: string;
        project_root: string;
        title: string;
        brief: string;
        state: CaseState;
        reason: string | null;
        revision: number;
        segment: number;
        config_json: string;
        members_json: string;
      }
    | undefined;
  if (!row) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Worker 实例：${workerId}`, {
      reason: 'worker_not_found',
      details: { workerId },
    });
  }
  const config = parseJsonObject(row.config_json);
  const v6 = parseV6WorkerConfig(config['v6']);
  if (!v6) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `目标 ${workerId} 不是 V6 Worker 实例（历史 V5 Case 或协作房间不可按 workerId 操作）。`,
      { reason: 'not_a_v6_worker', details: { workerId } },
    );
  }
  return { ...row, config, v6 };
}

/** 单条索引查询（走 runs_case_idx）扫描该 Worker 跨房外与历次借入房间的全部未释放 Run。 */
export function queryWorkerUnreleasedRunsInTx(
  db: SqliteDatabaseLike,
  workerId: string,
  v6: V6WorkerConfig,
  extraCaseIds?: readonly string[],
): WorkerUnreleasedScan {
  const candidateCaseIds = buildWorkerCandidateCaseIds(workerId, v6, extraCaseIds);
  const placeholders = candidateCaseIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, case_id, status
       FROM runs
       WHERE case_id IN (${placeholders})
         AND released_at IS NULL
         AND (case_id = ? OR json_extract(execution_json, '$.workerInstanceId') = ?)
       ORDER BY created_at ASC, id ASC`,
    )
    .all(...candidateCaseIds, workerId, workerId) as Array<{
    id: string;
    case_id: string;
    status: string;
  }>;

  const activeRunIds: string[] = [];
  const unresolvedRunIds: string[] = [];
  const conflictingCaseIds: string[] = [];
  const seenCase = new Set<string>();
  for (const r of rows) {
    if (!seenCase.has(r.case_id)) {
      seenCase.add(r.case_id);
      conflictingCaseIds.push(r.case_id);
    }
    if (isActiveRunStatus(r.status)) {
      activeRunIds.push(r.id);
    } else {
      unresolvedRunIds.push(r.id);
    }
  }
  return {
    activeRunIds: Object.freeze(activeRunIds),
    unresolvedRunIds: Object.freeze(unresolvedRunIds),
    conflictingCaseIds: Object.freeze(conflictingCaseIds),
  };
}

/** 断言 V6 Worker 全仓物理空闲（无在途 Run 且无未释放 unknown/孤儿占位）。 */
export function assertWorkerPhysicallyFreeInTx(
  db: SqliteDatabaseLike,
  workerId: string,
  v6: V6WorkerConfig,
  extraCaseIds?: readonly string[],
): void {
  const scan = queryWorkerUnreleasedRunsInTx(db, workerId, v6, extraCaseIds);
  if (scan.activeRunIds.length > 0) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `Worker ${workerId} 当前仍有活跃运行未结束，拒绝并发操作。`,
      {
        reason: 'worker_busy',
        details: {
          reason: 'worker_busy',
          workerId,
          conflictingRunIds: scan.activeRunIds,
          conflictingCaseIds: scan.conflictingCaseIds,
          next: 'wait',
          ...(scan.unresolvedRunIds.length > 0 ? { unresolvedRunIds: scan.unresolvedRunIds } : {}),
        },
      },
    );
  }
  if (scan.unresolvedRunIds.length > 0) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `Worker ${workerId} 存在未显式释放的 unknown 运行占位，请先执行 release。`,
      {
        reason: 'unresolved_runs',
        details: {
          reason: 'unresolved_runs',
          workerId,
          unresolvedRunIds: scan.unresolvedRunIds,
          conflictingCaseIds: scan.conflictingCaseIds,
          next: 'release',
        },
      },
    );
  }
}

/** 按 workerInstanceId 加载配置并复用 assertWorkerPhysicallyFreeInTx 核验跨房外+已参与房零未释放占位。 */
export function assertWorkerInstancePhysicallyFreeInTx(
  db: SqliteDatabaseLike,
  workerInstanceId: string,
  extraCaseIds?: readonly string[],
): void {
  const row = db
    .prepare(`SELECT config_json FROM cases WHERE id = ?`)
    .get(workerInstanceId) as { config_json: string } | undefined;
  const parsedV6 = row ? parseV6WorkerConfig(parseJsonObject(row.config_json)['v6']) : null;
  const effectiveV6: V6WorkerConfig = parsedV6 ?? {
    version: 6,
    kind: 'worker',
    keep: true,
    turnRetireOnClean: false,
    profile: workerInstanceId,
    adapter: 'unknown',
    leasedCaseId: null,
    leasedMemberId: null,
    participatedCaseIds: Object.freeze([]),
    retiredAt: null,
    retireReason: null,
  };
  assertWorkerPhysicallyFreeInTx(db, workerInstanceId, effectiveV6, extraCaseIds);
}

/** 原子借入持久 Worker 至指定协作房间（0..1 租约：校验 keep=true、未退役、未租出、全仓物理空闲）。 */
export function acquireWorkerLeaseInTx(
  db: SqliteDatabaseLike,
  params: {
    readonly workerId: string;
    readonly roomId: string;
    readonly seatId: string;
    readonly now: string;
  },
): AcquiredWorkerLeaseInfo {
  const { workerId, roomId, seatId, now } = params;
  const workerRow = loadV6WorkerRowInTx(db, workerId);
  if (workerRow.state === 'closed') {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `Worker ${workerId} 已退役，无法借入协作房间。`,
      { reason: 'worker_retired', details: { workerId } },
    );
  }
  if (!workerRow.v6.keep) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `Worker ${workerId} 为非持久实例（keep=false），仅 keep=true 的持久 Worker 允许借入房间。`,
      { reason: 'worker_not_persistent', details: { workerId } },
    );
  }
  if (workerRow.v6.leasedCaseId !== null) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `Worker ${workerId} 已被房间 ${workerRow.v6.leasedCaseId} 借入，禁止一机多租。`,
      {
        reason: 'worker_leased',
        details: {
          reason: 'worker_leased',
          workerId,
          conflictingCaseIds: [workerRow.v6.leasedCaseId],
        },
      },
    );
  }
  assertWorkerPhysicallyFreeInTx(db, workerId, workerRow.v6);

  const nextParticipated = dedupeStrings([...workerRow.v6.participatedCaseIds, roomId]);
  const nextV6: V6WorkerConfig = {
    ...workerRow.v6,
    leasedCaseId: roomId,
    leasedMemberId: seatId,
    participatedCaseIds: nextParticipated,
  };
  const nextConfig = { ...workerRow.config, v6: nextV6 };
  db.prepare(
    `UPDATE cases SET config_json = ?, revision = ?, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(nextConfig), workerRow.revision + 1, now, workerId);

  const members = parseJsonArray<Record<string, unknown>>(workerRow.members_json);
  const sole = members[0] ?? {};
  const snaps = workerRow.config['memberExecutionSnapshots'];
  const soleSnap =
    snaps && typeof snaps === 'object' && !Array.isArray(snaps)
      ? ((snaps as Record<string, unknown>)['m1'] as Readonly<Record<string, unknown>> | undefined)
      : undefined;
  const optStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

  return {
    workerId,
    profile: workerRow.v6.profile,
    adapter: workerRow.v6.adapter,
    purpose: optStr(sole['purpose']) ?? 'consult',
    ...(optStr(sole['model']) ? { model: optStr(sole['model']) } : {}),
    ...(optStr(sole['thoughtLevel']) ? { thoughtLevel: optStr(sole['thoughtLevel']) } : {}),
    ...(sole['mode'] === null || (typeof sole['mode'] === 'string' && sole['mode'].trim().length > 0)
      ? { mode: sole['mode'] as string | null }
      : {}),
    ...(optStr(sole['threadId']) ?? optStr(workerRow.config['threadId'])
      ? { threadId: optStr(sole['threadId']) ?? optStr(workerRow.config['threadId']) }
      : {}),
    ...(optStr(sole['sessionKey']) ? { sessionKey: optStr(sole['sessionKey']) } : {}),
    ...(optStr(sole['memoryKey']) ? { memoryKey: optStr(sole['memoryKey']) } : {}),
    ...(optStr(sole['explicitMemoryKey']) ?? optStr(workerRow.config['explicitMemoryKey'])
      ? { explicitMemoryKey: optStr(sole['explicitMemoryKey']) ?? optStr(workerRow.config['explicitMemoryKey']) }
      : {}),
    ...(sole['memoryScope'] === null || typeof sole['memoryScope'] === 'string'
      ? { memoryScope: sole['memoryScope'] as string | null }
      : {}),
    ...(optStr(sole['hermesHome']) ? { hermesHome: optStr(sole['hermesHome']) } : {}),
    ...(soleSnap ? { executionSnapshot: soleSnap } : {}),
  };
}

/** 原子归还单个持久 Worker 的房间租约（保留 participatedCaseIds 与持久目录，不删除工件）。 */
export function releaseWorkerLeaseInTx(
  db: SqliteDatabaseLike,
  params: {
    readonly workerId: string;
    readonly roomId: string;
    readonly now: string;
  },
): boolean {
  const { workerId, roomId, now } = params;
  const row = db
    .prepare(`SELECT id, revision, config_json FROM cases WHERE id = ?`)
    .get(workerId) as { id: string; revision: number; config_json: string } | undefined;
  if (!row) return false;
  const config = parseJsonObject(row.config_json);
  const v6 = parseV6WorkerConfig(config['v6']);
  if (!v6 || v6.leasedCaseId !== roomId) return false;

  const nextV6: V6WorkerConfig = {
    ...v6,
    leasedCaseId: null,
    leasedMemberId: null,
  };
  db.prepare(
    `UPDATE cases SET config_json = ?, revision = ?, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify({ ...config, v6: nextV6 }), row.revision + 1, now, workerId);
  return true;
}

/** 原子归还某协作房间名下全部借入持久 Worker 的租约（供 closeCaseTx 调用）。 */
export function releaseAllRoomWorkerLeasesInTx(
  db: SqliteDatabaseLike,
  roomId: string,
  now: string,
): readonly string[] {
  const released: string[] = [];
  const seen = new Set<string>();

  const roomRow = db
    .prepare(`SELECT members_json FROM cases WHERE id = ?`)
    .get(roomId) as { members_json: string } | undefined;
  if (roomRow) {
    const members = parseJsonArray<Record<string, unknown>>(roomRow.members_json);
    for (const m of members) {
      if (m['seatKind'] === 'borrowed' && typeof m['workerInstanceId'] === 'string') {
        const wid = m['workerInstanceId'].trim();
        if (wid && !seen.has(wid)) {
          seen.add(wid);
          if (releaseWorkerLeaseInTx(db, { workerId: wid, roomId, now })) {
            released.push(wid);
          }
        }
      }
    }
  }

  // 纵深补齐：扫描任何仍指向本 roomId 的 leasedCaseId（防止脏数据残租）
  const extraRows = db
    .prepare(
      `SELECT id FROM cases
       WHERE template = 'single'
         AND json_extract(config_json, '$.v6.kind') = 'worker'
         AND json_extract(config_json, '$.v6.leasedCaseId') = ?`,
    )
    .all(roomId) as Array<{ id: string }>;
  for (const r of extraRows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    if (releaseWorkerLeaseInTx(db, { workerId: r.id, roomId, now })) {
      released.push(r.id);
    }
  }

  return Object.freeze(released);
}
