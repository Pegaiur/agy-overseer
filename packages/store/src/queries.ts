// packages/store/src/queries.ts — 核心只读查询投影（queryRequest / Status / Detail / 键集分页 list / listProjects）

import {
  ContractError,
  ERROR_CODES,
  buildExitEnvelope,
  normalizeLegacyWaitingExit,
  parseExitFact,
  type CaseState,
  type CaseTemplate,
  type ExitEnvelope,
  type PendingWake,
  type PendingWakeEntryPort,
  type PostKind,
  type RunAccess,
  type RunStatus,
  type SendState,
  type StopEvidence,
  type StoreActivityCountsPort,
} from '@ovsr/protocol';
import {
  parseJsonArray,
  parseJsonObject,
  type SqliteDatabaseLike,
} from './db-types.ts';

export interface RequestQueryView {
  readonly requestId: string;
  readonly postId: number;
  readonly caseId: string;
  readonly segment: number;
  readonly action: string | null;
  readonly pending: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receipt: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface RunStatusView {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly instanceId: string;
  readonly status: RunStatus;
  readonly reason: string | null;
  readonly sendState: SendState;
  readonly activityText: string | null;
  readonly isUnresolvedUnknown: boolean;
  readonly stopEvidence: StopEvidence | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly releasedAt: string | null;
}

export interface CaseStatusView {
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly title: string;
  readonly state: CaseState;
  readonly reason: string | null;
  readonly revision: number;
  readonly segment: number;
  readonly remainingRuns: number;
  readonly currentV: number;
  readonly currentQ: number;
  readonly activeRunCount: number;
  readonly unresolvedRunIds: readonly string[];
  readonly exit: ExitEnvelope | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface WorkspaceView {
  readonly id: string;
  readonly checkoutKey: string;
  readonly checkoutRoot: string;
  readonly repoKey: string;
  readonly kind: string;
  readonly baseCommit: string | null;
  readonly ownerCaseId: string | null;
  readonly writerRunId: string | null;
  readonly lifecycle: Readonly<Record<string, unknown>>;
}

export interface RunDetailView extends RunStatusView {
  readonly triggerPostId: number | null;
  readonly workspaceId: string | null;
  readonly sessionKey: string | null;
  readonly memoryKey: string | null;
  readonly turnId: string | null;
  readonly input: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly workspace: WorkspaceView | null;
}

export interface PostView {
  readonly id: number;
  readonly caseId: string;
  readonly segment: number;
  readonly kind: PostKind;
  readonly fromMember: string | null;
  readonly toMembers: readonly string[] | null;
  readonly refPostId: number | null;
  readonly sourceRunId: string | null;
  readonly requestId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receipt: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
}

export interface CaseDetailView extends CaseStatusView {
  readonly brief: string;
  readonly actorSubject: string | null;
  readonly conversationId: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly members: readonly Record<string, unknown>[];
  readonly returnHolds: readonly unknown[];
  readonly runs: readonly RunStatusView[];
  readonly posts: readonly PostView[];
  readonly workspaces: readonly WorkspaceView[];
}

export interface KeysetPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface ListRunsOptions {
  readonly caseId?: string;
  readonly status?: RunStatus;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListCasesOptions {
  readonly projectId?: string;
  readonly state?: CaseState;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ProjectSummaryView {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly caseCount: number;
  readonly activeCaseCount: number;
  readonly lastUpdatedAt: string;
}

interface CursorPayload {
  readonly updatedAt: string;
  readonly id: string;
}

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): CursorPayload | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorPayload>;
    if (typeof parsed.updatedAt === 'string' && typeof parsed.id === 'string') {
      return { updatedAt: parsed.updatedAt, id: parsed.id };
    }
  } catch {
    // 交给下方统一报 INVALID_INPUT
  }
  throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法的分页游标：${cursor}`);
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '分页 limit 必须为 1–100 的整数。');
  }
  return limit;
}

function mapRunRowToStatus(row: Record<string, unknown>): RunStatusView {
  const resultObj =
    typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null;
  const rawEvidence = resultObj?.['stopEvidence'];
  const stopEvidence =
    rawEvidence && typeof rawEvidence === 'object' ? (rawEvidence as StopEvidence) : null;
  const status = row['status'] as RunStatus;
  const releasedAt = (row['released_at'] as string | null) ?? null;

  return {
    runId: String(row['id']),
    caseId: String(row['case_id']),
    segment: Number(row['segment']),
    memberId: String(row['member_id']),
    adapter: String(row['adapter']),
    purpose: String(row['purpose']),
    access: row['access'] as RunAccess,
    instanceId: String(row['instance_id']),
    status,
    reason: (row['reason'] as string | null) ?? null,
    sendState: row['send_state'] as SendState,
    activityText: (row['activity_text'] as string | null) ?? null,
    isUnresolvedUnknown: status === 'unknown' && releasedAt === null,
    stopEvidence,
    createdAt: String(row['created_at']),
    startedAt: (row['started_at'] as string | null) ?? null,
    updatedAt: String(row['updated_at']),
    endedAt: (row['ended_at'] as string | null) ?? null,
    releasedAt,
  };
}

function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceView {
  return {
    id: String(row['id']),
    checkoutKey: String(row['checkout_key']),
    checkoutRoot: String(row['checkout_root']),
    repoKey: String(row['repo_key']),
    kind: String(row['kind']),
    baseCommit: (row['base_commit'] as string | null) ?? null,
    ownerCaseId: (row['owner_case_id'] as string | null) ?? null,
    writerRunId: (row['writer_run_id'] as string | null) ?? null,
    lifecycle: parseJsonObject(row['lifecycle_json'] as string),
  };
}

function resolveCaseExitEnvelope(
  db: SqliteDatabaseLike,
  caseId: string,
  state: CaseState,
  reason: string | null,
  unresolvedRunIds: readonly string[],
): ExitEnvelope | null {
  if (state === 'running') return null;

  const latestExitControl = db
    .prepare(
      `SELECT payload_json, receipt_json FROM posts
       WHERE case_id = ? AND kind = 'control'
         AND (
           json_extract(payload_json, '$.exitFact') IS NOT NULL
           OR json_extract(receipt_json, '$.exitFact') IS NOT NULL
         )
       ORDER BY id DESC LIMIT 1`,
    )
    .get(caseId) as { payload_json: string; receipt_json: string } | undefined;

  let rawExit: unknown;
  if (latestExitControl) {
    const payload = parseJsonObject(latestExitControl.payload_json);
    const receipt = parseJsonObject(latestExitControl.receipt_json);
    rawExit = payload['exitFact'] ?? receipt['exitFact'];
  }

  const parsed = parseExitFact(rawExit);
  if (parsed) {
    const refreshedFact = {
      v: 1 as const,
      exitClass: parsed.exitClass,
      reason: parsed.reason,
      ...(parsed.triggerRunId !== undefined ? { triggerRunId: parsed.triggerRunId } : {}),
      ...(parsed.action !== undefined ? { action: parsed.action } : {}),
      ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
      ...(parsed.stoppedDuringSettlement ? { stoppedDuringSettlement: true } : {}),
      ...(unresolvedRunIds.length > 0 ? { unresolvedRunIds } : {}),
    };
    if (state === 'waiting') {
      return normalizeLegacyWaitingExit({
        rawExit: refreshedFact,
        caseReason: reason,
        unresolvedRunIds,
      });
    }
    return buildExitEnvelope(refreshedFact);
  }

  if (state === 'waiting') {
    return normalizeLegacyWaitingExit({
      rawExit: undefined,
      caseReason: reason,
      unresolvedRunIds,
    });
  }

  // closed 且无结构化 exitFact 的读边界兜底
  return buildExitEnvelope({
    v: 1,
    exitClass: 'converged',
    reason: reason ?? 'closed',
    ...(unresolvedRunIds.length > 0 ? { unresolvedRunIds } : {}),
  });
}

function mapCaseRowToStatus(db: SqliteDatabaseLike, row: Record<string, unknown>): CaseStatusView {
  const caseId = String(row['id']);
  const state = row['state'] as CaseState;
  const reason = (row['reason'] as string | null) ?? null;

  const activeCountRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs
       WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
    )
    .get(caseId) as { cnt?: number } | undefined;

  const unresolvedRows = db
    .prepare(
      `SELECT id FROM runs
       WHERE case_id = ? AND status = 'unknown' AND released_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId) as Array<{ id: string }>;

  const unresolvedRunIds = unresolvedRows.map((r) => r.id);
  const exit = resolveCaseExitEnvelope(db, caseId, state, reason, unresolvedRunIds);

  return {
    caseId,
    template: row['template'] as CaseTemplate,
    projectId: String(row['project_id']),
    projectRoot: String(row['project_root']),
    title: String(row['title']),
    state,
    reason,
    revision: Number(row['revision']),
    segment: Number(row['segment']),
    remainingRuns: Number(row['remaining_runs']),
    currentV: Number(row['current_v']),
    currentQ: Number(row['current_q']),
    activeRunCount: Number(activeCountRow?.cnt ?? 0),
    unresolvedRunIds,
    exit,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    closedAt: (row['closed_at'] as string | null) ?? null,
  };
}

export function queryRequestRead(
  db: SqliteDatabaseLike,
  requestId: string,
): RequestQueryView | null {
  const row = db
    .prepare(
      `SELECT id, case_id, segment, request_id, payload_json, receipt_json, created_at
       FROM posts WHERE request_id = ?`,
    )
    .get(requestId) as
    | {
        id: number;
        case_id: string;
        segment: number;
        request_id: string;
        payload_json: string;
        receipt_json: string;
        created_at: string;
      }
    | undefined;

  if (!row) return null;
  const payload = parseJsonObject(row.payload_json);
  const receipt = parseJsonObject(row.receipt_json);

  return {
    requestId: row.request_id,
    postId: row.id,
    caseId: row.case_id,
    segment: row.segment,
    action: typeof payload['action'] === 'string' ? payload['action'] : null,
    pending: receipt['pending'] === true,
    payload,
    receipt,
    createdAt: row.created_at,
  };
}

export function queryRunStatusRead(
  db: SqliteDatabaseLike,
  runId: string,
): RunStatusView | null {
  const row = db
    .prepare(`SELECT * FROM runs WHERE id = ?`)
    .get(runId) as Record<string, unknown> | undefined;
  return row ? mapRunRowToStatus(row) : null;
}

export function queryCaseStatusRead(
  db: SqliteDatabaseLike,
  caseId: string,
): CaseStatusView | null {
  const row = db
    .prepare(`SELECT * FROM cases WHERE id = ?`)
    .get(caseId) as Record<string, unknown> | undefined;
  return row ? mapCaseRowToStatus(db, row) : null;
}

export function queryRunDetailRead(
  db: SqliteDatabaseLike,
  runId: string,
): RunDetailView | null {
  const row = db
    .prepare(`SELECT * FROM runs WHERE id = ?`)
    .get(runId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const statusView = mapRunRowToStatus(row);
  const workspaceId = (row['workspace_id'] as string | null) ?? null;
  let workspace: WorkspaceView | null = null;
  if (workspaceId) {
    const wsRow = db
      .prepare(`SELECT * FROM workspaces WHERE id = ?`)
      .get(workspaceId) as Record<string, unknown> | undefined;
    workspace = wsRow ? mapWorkspaceRow(wsRow) : null;
  }

  return {
    ...statusView,
    triggerPostId: row['trigger_post_id'] !== null ? Number(row['trigger_post_id']) : null,
    workspaceId,
    sessionKey: (row['session_key'] as string | null) ?? null,
    memoryKey: (row['memory_key'] as string | null) ?? null,
    turnId: (row['turn_id'] as string | null) ?? null,
    input: parseJsonObject(row['input_json'] as string),
    execution: parseJsonObject(row['execution_json'] as string),
    binding: parseJsonObject(row['binding_json'] as string),
    result:
      typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null,
    workspace,
  };
}

export function queryWorkspaceRead(
  db: SqliteDatabaseLike,
  workspaceId: string,
): WorkspaceView | null {
  const row = db
    .prepare(`SELECT * FROM workspaces WHERE id = ?`)
    .get(workspaceId) as Record<string, unknown> | undefined;
  return row ? mapWorkspaceRow(row) : null;
}

export function queryCaseDetailRead(
  db: SqliteDatabaseLike,
  caseId: string,
): CaseDetailView | null {
  const row = db
    .prepare(`SELECT * FROM cases WHERE id = ?`)
    .get(caseId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const statusView = mapCaseRowToStatus(db, row);
  const runRows = db
    .prepare(`SELECT * FROM runs WHERE case_id = ? ORDER BY segment ASC, created_at ASC, id ASC`)
    .all(caseId) as Array<Record<string, unknown>>;
  const postRows = db
    .prepare(`SELECT * FROM posts WHERE case_id = ? ORDER BY id ASC`)
    .all(caseId) as Array<Record<string, unknown>>;
  const wsRows = db
    .prepare(
      `SELECT DISTINCT w.* FROM workspaces w
       LEFT JOIN runs r ON r.workspace_id = w.id
       WHERE w.owner_case_id = ? OR r.case_id = ?
       ORDER BY w.id ASC`,
    )
    .all(caseId, caseId) as Array<Record<string, unknown>>;

  return {
    ...statusView,
    brief: String(row['brief']),
    actorSubject: (row['actor_subject'] as string | null) ?? null,
    conversationId: (row['conversation_id'] as string | null) ?? null,
    config: parseJsonObject(row['config_json'] as string),
    members: parseJsonArray<Record<string, unknown>>(row['members_json'] as string),
    returnHolds: parseJsonArray<unknown>(row['return_holds_json'] as string),
    runs: runRows.map(mapRunRowToStatus),
    posts: postRows.map((p) => ({
      id: Number(p['id']),
      caseId: String(p['case_id']),
      segment: Number(p['segment']),
      kind: p['kind'] as PostKind,
      fromMember: (p['from_member'] as string | null) ?? null,
      toMembers:
        typeof p['to_members_json'] === 'string'
          ? parseJsonArray<string>(p['to_members_json'])
          : null,
      refPostId: p['ref_post_id'] !== null ? Number(p['ref_post_id']) : null,
      sourceRunId: (p['source_run_id'] as string | null) ?? null,
      requestId: (p['request_id'] as string | null) ?? null,
      payload: parseJsonObject(p['payload_json'] as string),
      receipt:
        typeof p['receipt_json'] === 'string' ? parseJsonObject(p['receipt_json']) : null,
      createdAt: String(p['created_at']),
    })),
    workspaces: wsRows.map(mapWorkspaceRow),
  };
}

export function listRunsRead(
  db: SqliteDatabaseLike,
  options: ListRunsOptions = {},
): KeysetPage<RunStatusView> {
  const limit = normalizeLimit(options.limit);
  const cursor = decodeCursor(options.cursor);
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.caseId) {
    conditions.push('case_id = ?');
    params.push(options.caseId);
  }
  if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  if (cursor) {
    conditions.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
    params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM runs ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`)
    .all(...params, limit + 1) as Array<Record<string, unknown>>;

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const items = sliced.map(mapRunRowToStatus);
  const last = items[items.length - 1];

  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.runId) : null,
  };
}

export function listCasesRead(
  db: SqliteDatabaseLike,
  options: ListCasesOptions = {},
): KeysetPage<CaseStatusView> {
  const limit = normalizeLimit(options.limit);
  const cursor = decodeCursor(options.cursor);
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.projectId) {
    conditions.push('project_id = ?');
    params.push(options.projectId);
  }
  if (options.state) {
    conditions.push('state = ?');
    params.push(options.state);
  }
  if (cursor) {
    conditions.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
    params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM cases ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`)
    .all(...params, limit + 1) as Array<Record<string, unknown>>;

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const items = sliced.map((r) => mapCaseRowToStatus(db, r));
  const last = items[items.length - 1];

  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.caseId) : null,
  };
}

export function listProjectsRead(db: SqliteDatabaseLike): readonly ProjectSummaryView[] {
  const rows = db
    .prepare(
      `SELECT
         project_id,
         MAX(project_root) AS project_root,
         COUNT(*) AS case_count,
         SUM(CASE WHEN state != 'closed' THEN 1 ELSE 0 END) AS active_case_count,
         MAX(updated_at) AS last_updated_at
       FROM cases
       GROUP BY project_id
       ORDER BY last_updated_at DESC, project_id ASC`,
    )
    .all() as Array<{
    project_id: string;
    project_root: string;
    case_count: number;
    active_case_count: number;
    last_updated_at: string;
  }>;

  return rows.map((r) => ({
    projectId: r.project_id,
    projectRoot: r.project_root,
    caseCount: Number(r.case_count),
    activeCaseCount: Number(r.active_case_count),
    lastUpdatedAt: r.last_updated_at,
  }));
}

/** 扫描所有 Case 中尚未清除的 pendingWakes（供 Sidecar 启动补发 .done 信号）。 */
export function listPendingWakesRead(db: SqliteDatabaseLike): readonly PendingWakeEntryPort[] {
  const rows = db
    .prepare(`SELECT id, config_json FROM cases ORDER BY updated_at ASC, id ASC`)
    .all() as Array<{ id: string; config_json: string }>;

  const entries: PendingWakeEntryPort[] = [];
  for (const row of rows) {
    const config = parseJsonObject(row.config_json);
    const wakes = config['pendingWakes'];
    if (!Array.isArray(wakes)) continue;
    for (const raw of wakes) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Partial<PendingWake>;
      if (typeof obj.key === 'string' && (obj.scope === 'run' || obj.scope === 'segment')) {
        entries.push({ caseId: row.id, wake: obj as PendingWake });
      }
    }
  }
  return entries;
}

/** 精确 SQL COUNT(*) 聚合活跃 Run、running Case 与 waiting Case 数（无分页上限截断）。 */
export function getActivityCountsRead(db: SqliteDatabaseLike): StoreActivityCountsPort {
  const runRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('starting', 'running', 'stopping')`,
    )
    .get() as { cnt?: number } | undefined;
  const caseRow = db
    .prepare(
      `SELECT
         SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS active_cases,
         SUM(CASE WHEN state = 'waiting' THEN 1 ELSE 0 END) AS waiting_cases
       FROM cases`,
    )
    .get() as { active_cases?: number | null; waiting_cases?: number | null } | undefined;

  return {
    activeRuns: Number(runRow?.cnt ?? 0),
    activeCases: Number(caseRow?.active_cases ?? 0),
    waitingCases: Number(caseRow?.waiting_cases ?? 0),
  };
}
