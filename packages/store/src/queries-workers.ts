// packages/store/src/queries-workers.ts — V6 Worker 零 N+1 批量列表视图与跨房历史查询

import {
  ContractError,
  ERROR_CODES,
  isActiveRunStatus,
  isWorkerRuntimeState,
  parseV6WorkerConfig,
  type BoardActiveWorkerSummary,
  type CaseState,
  type RunAccess,
  type RunStatus,
  type WorkerInstanceSummary,
  type WorkerRuntimeState,
} from '@ovsr/protocol';
import { decodeLocalPathOrFileUri } from '@ovsr/platform';
import {
  collectCaseCandidatePaths,
  resolveBoardWorkspaceMatchPaths,
} from './board-cursor.ts';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { mapWorkspaceRow } from './queries-row-mappers.ts';
import type { WorkspaceView } from './queries-types.ts';
import { buildWorkerCandidateCaseIds, loadV6WorkerRowInTx } from './writes-worker.ts';

export const WORKERS_VIEW_DEFAULT_LIMIT = 20 as const;
export const WORKERS_VIEW_MAX_LIMIT = 50 as const;
const WORKERS_FILTER_BATCH_MIN = 64;

export interface QueryWorkersViewOptions {
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly state?: WorkerRuntimeState;
  readonly keep?: boolean;
  readonly leased?: boolean;
  readonly adapter?: string;
  readonly conversationId?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly now?: string;
}

export interface WorkersViewResult {
  readonly asOf: string;
  readonly workers: readonly WorkerInstanceSummary[];
  readonly nextCursor: string | null;
}

export interface WorkerRunHistoryEntry {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly status: RunStatus;
  readonly reason: string | null;
  readonly sessionKey: string | null;
  readonly memoryKey: string | null;
  readonly turnId: string | null;
  readonly workerInstanceId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly workspace: WorkspaceView | null;
  readonly projectRoot: string;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly releasedAt: string | null;
}

interface WorkerCursor {
  readonly updatedAt: string;
  readonly id: string;
}

function encodeWorkerCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id }), 'utf8').toString('base64url');
}

function decodeWorkerCursor(cursor: string | undefined): WorkerCursor | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<WorkerCursor>;
    if (typeof parsed.updatedAt === 'string' && typeof parsed.id === 'string') {
      return { updatedAt: parsed.updatedAt, id: parsed.id };
    }
  } catch {
    // 交给下方统一抛错
  }
  throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法的 workers 分页游标：${cursor}`);
}

function deriveWorkerRuntimeState(params: {
  readonly caseState: CaseState;
  readonly activeRunIds: readonly string[];
  readonly unresolvedRunIds: readonly string[];
}): WorkerRuntimeState {
  if (params.activeRunIds.length > 0) return 'busy';
  if (params.unresolvedRunIds.length > 0) return 'unresolved';
  if (params.caseState === 'closed') return 'retired';
  return 'idle';
}

interface RawWorkerCaseRow {
  readonly id: string;
  readonly project_id: string;
  readonly project_root: string;
  readonly conversation_id: string | null;
  readonly title: string;
  readonly state: CaseState;
  readonly revision: number;
  readonly segment: number;
  readonly config_json: string;
  readonly members_json: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at: string | null;
}

/**
 * 批量读取目标 Worker 集合的未释放 Run 与最新 1 条 Run（供 queryWorkersViewRead 与 queryBoardActiveWorkersRead 共享）：
 * 在 SQL WHERE 侧直接限定目标 owner_id 集合，窗口计算前排除同房其他内联席与其他借入 Worker，
 * 确保 SQL 返回行数严格受目标 Worker 数量上界约束。
 */
function loadBatchWorkerRunStats(
  db: SqliteDatabaseLike,
  workerIds: readonly string[],
  candidateCaseIds: ReadonlySet<string>,
): {
  readonly activeByWorker: Map<string, string[]>;
  readonly unresolvedByWorker: Map<string, string[]>;
  readonly latestByWorker: Map<string, { readonly id: string; readonly status: RunStatus }>;
} {
  const activeByWorker = new Map<string, string[]>();
  const unresolvedByWorker = new Map<string, string[]>();
  const latestByWorker = new Map<string, { readonly id: string; readonly status: RunStatus }>();

  const uniqueWorkerIds = [...new Set(workerIds)];
  const allCids = [...candidateCaseIds];
  if (uniqueWorkerIds.length === 0 || allCids.length === 0) {
    return { activeByWorker, unresolvedByWorker, latestByWorker };
  }

  const casePlaceholders = allCids.map(() => '?').join(', ');
  const workerPlaceholders = uniqueWorkerIds.map(() => '?').join(', ');
  const ownerExpr = `COALESCE(NULLIF(json_extract(execution_json, '$.workerInstanceId'), ''), case_id)`;

  const unreleasedRows = db
    .prepare(
      `SELECT id, status, ${ownerExpr} AS owner_id
       FROM runs
       WHERE case_id IN (${casePlaceholders})
         AND released_at IS NULL
         AND ${ownerExpr} IN (${workerPlaceholders})
       ORDER BY created_at ASC, id ASC`,
    )
    .all(...allCids, ...uniqueWorkerIds) as Array<{
    id: string;
    status: string;
    owner_id: string;
  }>;

  for (const r of unreleasedRows) {
    if (isActiveRunStatus(r.status)) {
      const arr = activeByWorker.get(r.owner_id) ?? [];
      arr.push(r.id);
      activeByWorker.set(r.owner_id, arr);
    } else {
      const arr = unresolvedByWorker.get(r.owner_id) ?? [];
      arr.push(r.id);
      unresolvedByWorker.set(r.owner_id, arr);
    }
  }

  const latestRows = db
    .prepare(
      `WITH ranked AS (
         SELECT id, status,
                ${ownerExpr} AS owner_id,
                ROW_NUMBER() OVER (
                  PARTITION BY ${ownerExpr}
                  ORDER BY created_at DESC, id DESC
                ) AS rn
         FROM runs
         WHERE case_id IN (${casePlaceholders})
           AND ${ownerExpr} IN (${workerPlaceholders})
       )
       SELECT id, status, owner_id FROM ranked WHERE rn = 1`,
    )
    .all(...allCids, ...uniqueWorkerIds) as Array<{
    id: string;
    status: RunStatus;
    owner_id: string;
  }>;

  for (const r of latestRows) {
    if (!latestByWorker.has(r.owner_id)) {
      latestByWorker.set(r.owner_id, { id: r.id, status: r.status });
    }
  }

  return { activeByWorker, unresolvedByWorker, latestByWorker };
}

/**
 * view='workers'：常数次批量 SQL（零 N+1）查询 V6 Worker 实例列表，
 * 按 4 态纯派生规则（busy / unresolved / retired / idle）与键集游标分页返回。
 */
export function queryWorkersViewRead(
  db: SqliteDatabaseLike,
  options: QueryWorkersViewOptions = {},
): WorkersViewResult {
  if (options.projectId && options.projectPath) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectId 与 projectPath 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  if (options.state !== undefined && !isWorkerRuntimeState(options.state)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 workers.state：${String(options.state)}（仅允许 idle / busy / unresolved / retired）。`,
    );
  }
  const limit = options.limit ?? WORKERS_VIEW_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > WORKERS_VIEW_MAX_LIMIT) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `workers 分页 limit 必须为 1–${WORKERS_VIEW_MAX_LIMIT} 的整数。`,
    );
  }
  const cursor = decodeWorkerCursor(options.cursor);
  const asOf = options.now ?? new Date().toISOString();

  const normalizedProjectPath = options.projectPath
    ? decodeLocalPathOrFileUri(options.projectPath)
    : undefined;
  const matchPaths = normalizedProjectPath
    ? resolveBoardWorkspaceMatchPaths(db, { projectPath: normalizedProjectPath })
    : [];
  const hasPathFilter = matchPaths.length > 0;
  const matchPathSet = new Set(matchPaths);

  const baseConds: string[] = [
    `template = 'single'`,
    `json_extract(config_json, '$.v6.kind') = 'worker'`,
  ];
  const baseParams: unknown[] = [];

  if (options.projectId) {
    baseConds.push('project_id = ?');
    baseParams.push(options.projectId);
  }
  if (options.conversationId) {
    baseConds.push('conversation_id = ?');
    baseParams.push(options.conversationId);
  }
  if (options.adapter) {
    baseConds.push(`json_extract(config_json, '$.v6.adapter') = ?`);
    baseParams.push(options.adapter);
  }
  if (typeof options.keep === 'boolean') {
    baseConds.push(`json_extract(config_json, '$.v6.keep') = ?`);
    baseParams.push(options.keep ? 1 : 0);
  }
  if (typeof options.leased === 'boolean') {
    baseConds.push(
      options.leased
        ? `json_extract(config_json, '$.v6.leasedCaseId') IS NOT NULL`
        : `json_extract(config_json, '$.v6.leasedCaseId') IS NULL`,
    );
  }

  const needsPostFilter = hasPathFilter || options.state !== undefined;
  const batchSize = needsPostFilter ? Math.max(WORKERS_FILTER_BATCH_MIN, limit + 1) : limit + 1;
  const matched: WorkerInstanceSummary[] = [];
  let scanCursor: WorkerCursor | null = cursor;

  while (matched.length < limit + 1) {
    const conds = [...baseConds];
    const params = [...baseParams];
    if (scanCursor) {
      conds.push('(updated_at < ? OR (updated_at = ? AND id > ?))');
      params.push(scanCursor.updatedAt, scanCursor.updatedAt, scanCursor.id);
    }

    const batch = db
      .prepare(
        `SELECT id, project_id, project_root, conversation_id, title, state,
                revision, segment, config_json, members_json, created_at, updated_at, closed_at
         FROM cases
         WHERE ${conds.join(' AND ')}
         ORDER BY updated_at DESC, id ASC
         LIMIT ?`,
      )
      .all(...params, batchSize) as RawWorkerCaseRow[];

    if (batch.length === 0) break;

    // 预解析本批 Worker 元信息并收集全批合并的 candidateCaseIds
    const parsedBatch: Array<{
      readonly row: RawWorkerCaseRow;
      readonly v6: NonNullable<ReturnType<typeof parseV6WorkerConfig>>;
      readonly candidateSet: ReadonlySet<string>;
    }> = [];
    const allCandidateCaseIds = new Set<string>();

    for (const row of batch) {
      if (hasPathFilter) {
        const cPaths = collectCaseCandidatePaths(row.project_root, row.config_json);
        if (!cPaths.some((p) => matchPathSet.has(p))) continue;
      }
      const cfg = parseJsonObject(row.config_json);
      const v6 = parseV6WorkerConfig(cfg['v6']);
      if (!v6) continue;
      const cands = buildWorkerCandidateCaseIds(row.id, v6);
      for (const cid of cands) allCandidateCaseIds.add(cid);
      parsedBatch.push({ row, v6, candidateSet: new Set(cands) });
    }

    // 单次批量查询目标 Worker 集合的未释放 Run + 最新 Run（SQL 侧窗口前按目标 owner_id 预过滤，不物化无关席位分区）
    const stats =
      parsedBatch.length > 0 && allCandidateCaseIds.size > 0
        ? loadBatchWorkerRunStats(
            db,
            parsedBatch.map((item) => item.row.id),
            allCandidateCaseIds,
          )
        : {
            activeByWorker: new Map<string, string[]>(),
            unresolvedByWorker: new Map<string, string[]>(),
            latestByWorker: new Map<string, { readonly id: string; readonly status: RunStatus }>(),
          };
    const { activeByWorker, unresolvedByWorker, latestByWorker } = stats;

    for (const item of parsedBatch) {
      const { row, v6 } = item;
      const activeRunIds = activeByWorker.get(row.id) ?? [];
      const unresolvedRunIds = unresolvedByWorker.get(row.id) ?? [];
      const runtimeState = deriveWorkerRuntimeState({
        caseState: row.state,
        activeRunIds,
        unresolvedRunIds,
      });
      if (options.state !== undefined && runtimeState !== options.state) continue;

      const members = parseJsonArray<Record<string, unknown>>(row.members_json);
      const sole = members[0] ?? {};
      const purpose =
        typeof sole['purpose'] === 'string' && sole['purpose'].trim().length > 0
          ? sole['purpose'].trim()
          : 'consult';
      const access: RunAccess = sole['access'] === 'write' ? 'write' : 'read';
      const latest = latestByWorker.get(row.id) ?? null;

      matched.push({
        workerId: row.id,
        projectId: row.project_id,
        projectRoot: row.project_root,
        conversationId: row.conversation_id,
        title: row.title,
        profile: v6.profile,
        adapter: v6.adapter,
        purpose,
        access,
        keep: v6.keep,
        runtimeState,
        revision: row.revision,
        segment: row.segment,
        leasedCaseId: v6.leasedCaseId,
        leasedMemberId: v6.leasedMemberId,
        participatedCaseIds: v6.participatedCaseIds,
        activeRunIds: Object.freeze(activeRunIds),
        unresolvedRunIds: Object.freeze(unresolvedRunIds),
        latestRunId: latest?.id ?? null,
        latestRunStatus: latest?.status ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        retiredAt: v6.retiredAt ?? row.closed_at,
      });

      if (matched.length >= limit + 1) break;
    }

    if (batch.length < batchSize) break;
    const lastScanned = batch[batch.length - 1]!;
    scanCursor = { updatedAt: lastScanned.updated_at, id: lastScanned.id };
  }

  const hasMore = matched.length > limit;
  const sliced = hasMore ? matched.slice(0, limit) : matched;
  const last = sliced[sliced.length - 1];

  return {
    asOf,
    workers: Object.freeze(sliced),
    nextCursor: hasMore && last ? encodeWorkerCursor(last.updatedAt, last.workerId) : null,
  };
}

export interface QueryBoardActiveWorkersOptions {
  readonly conversationId?: string | null;
  readonly projectId?: string | null;
  readonly workspaceMatchPaths?: readonly string[];
  readonly adapter?: string;
  readonly limit?: number;
}

/**
 * 看板专用活跃持久 Worker 零 N+1 批量聚合（仅包含 keep: true 且非 retired 的运行期持久 Worker）：
 * 直接按条件批量查 V6 Worker 行并单次聚合跨房未释放 Run 与最新 Run，供 open_board / board_list 的 Workers 抽屉消费。
 */
export function queryBoardActiveWorkersRead(
  db: SqliteDatabaseLike,
  options: QueryBoardActiveWorkersOptions = {},
): readonly BoardActiveWorkerSummary[] {
  const limit = Math.min(WORKERS_VIEW_MAX_LIMIT, Math.max(1, options.limit ?? WORKERS_VIEW_MAX_LIMIT));
  const matchPaths = options.workspaceMatchPaths ?? [];
  const hasPathFilter = matchPaths.length > 0;
  const matchPathSet = new Set(matchPaths);

  const baseConds: string[] = [
    `template = 'single'`,
    `state != 'closed'`,
    `json_extract(config_json, '$.v6.kind') = 'worker'`,
    `json_extract(config_json, '$.v6.keep') = 1`,
  ];
  const baseParams: unknown[] = [];

  if (options.conversationId) {
    baseConds.push('conversation_id = ?');
    baseParams.push(options.conversationId);
  }
  if (!hasPathFilter && options.projectId) {
    baseConds.push('project_id = ?');
    baseParams.push(options.projectId);
  }
  if (options.adapter) {
    baseConds.push(`json_extract(config_json, '$.v6.adapter') = ?`);
    baseParams.push(options.adapter);
  }

  // 与 queryWorkersViewRead 同源游标分页扫描，避免路径过滤时漏掉排在首批全局候选之后的持久 Worker
  const batchSize = hasPathFilter ? Math.max(WORKERS_FILTER_BATCH_MIN, limit) : limit;
  const parsed: Array<{
    readonly row: RawWorkerCaseRow;
    readonly v6: NonNullable<ReturnType<typeof parseV6WorkerConfig>>;
  }> = [];
  const allCandidateCaseIds = new Set<string>();
  let scanCursor: WorkerCursor | null = null;

  while (parsed.length < limit) {
    const conds = [...baseConds];
    const params = [...baseParams];
    if (scanCursor) {
      conds.push('(updated_at < ? OR (updated_at = ? AND id > ?))');
      params.push(scanCursor.updatedAt, scanCursor.updatedAt, scanCursor.id);
    }

    const batch = db
      .prepare(
        `SELECT id, project_id, project_root, conversation_id, title, state,
                revision, segment, config_json, members_json, created_at, updated_at, closed_at
         FROM cases
         WHERE ${conds.join(' AND ')}
         ORDER BY updated_at DESC, id ASC
         LIMIT ?`,
      )
      .all(...params, batchSize) as RawWorkerCaseRow[];

    if (batch.length === 0) break;

    for (const row of batch) {
      if (hasPathFilter) {
        const cPaths = collectCaseCandidatePaths(row.project_root, row.config_json);
        if (!cPaths.some((p) => matchPathSet.has(p))) continue;
      }
      const cfg = parseJsonObject(row.config_json);
      const v6 = parseV6WorkerConfig(cfg['v6']);
      if (!v6 || !v6.keep) continue;
      for (const cid of buildWorkerCandidateCaseIds(row.id, v6)) {
        allCandidateCaseIds.add(cid);
      }
      parsed.push({ row, v6 });
      if (parsed.length >= limit) break;
    }

    if (batch.length < batchSize) break;
    const last = batch[batch.length - 1]!;
    scanCursor = { updatedAt: last.updated_at, id: last.id };
  }

  if (parsed.length === 0) return Object.freeze([]);

  const { activeByWorker, unresolvedByWorker, latestByWorker } = loadBatchWorkerRunStats(
    db,
    parsed.map((item) => item.row.id),
    allCandidateCaseIds,
  );

  const summaries: BoardActiveWorkerSummary[] = [];
  for (const { row, v6 } of parsed) {
    const runtimeState = deriveWorkerRuntimeState({
      caseState: row.state,
      activeRunIds: activeByWorker.get(row.id) ?? [],
      unresolvedRunIds: unresolvedByWorker.get(row.id) ?? [],
    });
    if (runtimeState === 'retired') continue;

    const members = parseJsonArray<Record<string, unknown>>(row.members_json);
    const sole = members[0] ?? {};
    const purpose =
      typeof sole['purpose'] === 'string' && sole['purpose'].trim().length > 0
        ? sole['purpose'].trim()
        : 'consult';
    const access: RunAccess = sole['access'] === 'write' ? 'write' : 'read';
    const latest = latestByWorker.get(row.id) ?? null;

    summaries.push({
      workerId: row.id,
      title: row.title,
      profile: v6.profile,
      adapter: v6.adapter,
      purpose,
      access,
      keep: v6.keep,
      runtimeState,
      leasedCaseId: v6.leasedCaseId,
      leasedMemberId: v6.leasedMemberId,
      projectId: row.project_id,
      projectRoot: row.project_root,
      conversationId: row.conversation_id,
      updatedAt: row.updated_at,
      latestRunId: latest?.id ?? null,
      latestRunStatus: latest?.status ?? null,
    });
  }

  return Object.freeze(summaries);
}

/**
 * 跨 [workerId, ...participatedCaseIds] 单次批量加载指定 V6 Worker 的全时间线运行历史
 * （供 Wave 2 session-reuse.ts 跨房连续会话链与 delta 追溯消费）。
 */
export function queryWorkerRunHistoryRead(
  db: SqliteDatabaseLike,
  workerId: string,
  options?: { readonly limit?: number },
): readonly WorkerRunHistoryEntry[] {
  const workerRow = loadV6WorkerRowInTx(db, workerId);
  const candidateCaseIds = buildWorkerCandidateCaseIds(workerId, workerRow.v6);
  const placeholders = candidateCaseIds.map(() => '?').join(', ');
  const limitClause =
    typeof options?.limit === 'number' && Number.isInteger(options.limit) && options.limit >= 1
      ? `LIMIT ${Math.min(500, options.limit)}`
      : '';

  const rows = db
    .prepare(
      `SELECT r.*, c.project_root AS _case_project_root
       FROM runs r
       JOIN cases c ON c.id = r.case_id
       WHERE r.case_id IN (${placeholders})
         AND (r.case_id = ? OR json_extract(r.execution_json, '$.workerInstanceId') = ?)
       ORDER BY r.created_at ASC, r.id ASC
       ${limitClause}`,
    )
    .all(...candidateCaseIds, workerId, workerId) as Array<Record<string, unknown>>;

  const wsIds = [
    ...new Set(
      rows
        .map((r) => r['workspace_id'])
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  const wsMap = new Map<string, WorkspaceView>();
  if (wsIds.length > 0) {
    const wsPlaceholders = wsIds.map(() => '?').join(', ');
    const wsRows = db
      .prepare(`SELECT * FROM workspaces WHERE id IN (${wsPlaceholders})`)
      .all(...wsIds) as Array<Record<string, unknown>>;
    for (const w of wsRows) {
      const mapped = mapWorkspaceRow(w);
      wsMap.set(mapped.id, mapped);
    }
  }

  return Object.freeze(
    rows.map((r) => {
      const wsId = (r['workspace_id'] as string | null) ?? null;
      return {
        runId: String(r['id']),
        caseId: String(r['case_id']),
        segment: Number(r['segment']),
        memberId: String(r['member_id']),
        adapter: String(r['adapter']),
        purpose: String(r['purpose']),
        access: r['access'] as RunAccess,
        status: r['status'] as RunStatus,
        reason: (r['reason'] as string | null) ?? null,
        sessionKey: (r['session_key'] as string | null) ?? null,
        memoryKey: (r['memory_key'] as string | null) ?? null,
        turnId: (r['turn_id'] as string | null) ?? null,
        workerInstanceId: workerId,
        input: parseJsonObject(r['input_json'] as string),
        execution: parseJsonObject(r['execution_json'] as string),
        binding: parseJsonObject(r['binding_json'] as string),
        result: typeof r['result_json'] === 'string' ? parseJsonObject(r['result_json']) : null,
        workspace: wsId ? (wsMap.get(wsId) ?? null) : null,
        projectRoot: String(r['_case_project_root'] ?? workerRow.project_root),
        createdAt: String(r['created_at']),
        startedAt: (r['started_at'] as string | null) ?? null,
        updatedAt: String(r['updated_at']),
        endedAt: (r['ended_at'] as string | null) ?? null,
        releasedAt: (r['released_at'] as string | null) ?? null,
      };
    }),
  );
}
