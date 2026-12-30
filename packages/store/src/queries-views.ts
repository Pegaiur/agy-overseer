// packages/store/src/queries-views.ts — 10 视图完整存储层投影（6144B compact 缩页、projectPath 筛选与 projects/list/case_list/status/detail）

import {
  ContractError,
  ERROR_CODES,
  QUERY_VIEW_LIMIT_BOUNDS,
  isV6WorkerCaseConfig,
  resolveExecutionSummary,
  type ActiveRunSummary,
  type CaseState,
  type CaseTemplate,
  type ExecutionSummary,
  type RunStatus,
} from '@ovsr/protocol';
import { decodeLocalPathOrFileUri } from '@ovsr/platform';
import {
  collectCaseCandidatePaths,
  resolveBoardWorkspaceMatchPaths,
  rowMatchesWorkspacePaths,
} from './board-cursor.ts';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { isIsolatedBlindSessionRun } from './legacy-payloads.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import {
  queryProjectsView,
  workspaceMatchesPathSet,
  type ProjectsViewResult,
  type QueryProjectsViewOptions,
} from './queries-projects.ts';
import { resolveCaseSelectedReportsSafe } from './queries-settlement.ts';
import {
  ARTIFACT_DEFAULT_LIMIT,
  ARTIFACT_MAX_LIMIT,
  ARTIFACT_MIN_LIMIT,
  alignUtf8End,
  queryArtifactView,
  queryReconcileTargetRead,
  type QueryArtifactInput,
  type QueryArtifactViewResult,
} from './queries-views-extra.ts';
import { type VisibilityViewer } from './visibility.ts';
import {
  extractRunObservabilitySummary,
  mapActiveRunRowToSummary,
  mapRunRowToStatus,
  type RunObservabilitySummary,
} from './queries-row-mappers.ts';
import {
  queryCaseDetailRead,
  queryCaseStatusRead,
  queryCaseStatusWithVisibilityRead,
  queryRequestRead,
  queryRunDetailRead,
  queryRunStatusRead,
  type CaseDetailReadOptions,
  type CaseDetailView,
  type CaseStatusView,
  type RequestQueryView,
  type RunDetailView,
  type RunStatusView,
} from './queries.ts';

export const COMPACT_LIST_BYTE_BUDGET = 6144 as const;
export const COMPACT_DEFAULT_LIMIT = 12 as const;
export const FULL_DEFAULT_LIMIT = 30 as const;
export const LIST_MAX_LIMIT = QUERY_VIEW_LIMIT_BOUNDS.list!.max;
const PATH_FILTER_BATCH_MIN = 64;

interface ViewCursor {
  readonly updatedAt: string;
  readonly id: string;
}

function encodeViewCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id }), 'utf8').toString('base64url');
}

function decodeViewCursor(cursor: string | undefined): ViewCursor | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<ViewCursor>;
    if (typeof parsed.updatedAt === 'string' && typeof parsed.id === 'string') {
      return { updatedAt: parsed.updatedAt, id: parsed.id };
    }
  } catch {
    // 交给下方统一抛 INVALID_INPUT
  }
  throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法分页游标：${cursor}`);
}

function normalizeViewListLimit(detail: 'compact' | 'full', limit: number | undefined): number {
  const resolved = limit ?? (detail === 'compact' ? COMPACT_DEFAULT_LIMIT : FULL_DEFAULT_LIMIT);
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > LIST_MAX_LIMIT) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `分页 limit 必须为 1–${LIST_MAX_LIMIT} 的整数。`);
  }
  return resolved;
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  const end = alignUtf8End(buf, 0, Math.max(0, maxBytes));
  return buf.subarray(0, end).toString('utf8');
}

function shrinkCompactPage<T extends { readonly updatedAt: string }>(
  items: readonly T[],
  hadMoreFromDb: boolean,
  asOf: string,
  listField: 'runs' | 'cases',
  getId: (item: T) => string,
): { readonly kept: readonly T[]; readonly nextCursor: string | null } {
  if (items.length === 0) return { kept: [], nextCursor: null };
  const kept: T[] = [];
  let truncatedByBudget = false;

  for (let i = 0; i < items.length; i += 1) {
    let candidate = items[i]!;
    kept.push(candidate);
    const probeCursor = encodeViewCursor(candidate.updatedAt, getId(candidate));
    const envelope = { asOf, [listField]: kept, nextCursor: probeCursor, blockedBy: [] };
    let bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    if (bytes > COMPACT_LIST_BYTE_BUDGET) {
      if (kept.length > 1) {
        kept.pop();
        truncatedByBudget = true;
        break;
      }
      const obj = { ...(candidate as unknown as Record<string, unknown>) };
      for (const field of ['preview', 'activityText', 'title'] as const) {
        if (typeof obj[field] !== 'string') continue;
        let maxF = 1024;
        while (bytes > COMPACT_LIST_BYTE_BUDGET && maxF >= 32) {
          obj[field] = truncateUtf8ToBytes(obj[field] as string, maxF);
          kept[0] = obj as unknown as T;
          bytes = Buffer.byteLength(
            JSON.stringify({ asOf, [listField]: kept, nextCursor: probeCursor, blockedBy: [] }),
            'utf8',
          );
          maxF = Math.floor(maxF / 2);
        }
      }
      candidate = obj as unknown as T;
      kept[0] = candidate;
      if (items.length > 1) {
        truncatedByBudget = true;
        break;
      }
    }
  }

  const hasMore = hadMoreFromDb || truncatedByBudget;
  const last = kept[kept.length - 1];
  return {
    kept,
    nextCursor: hasMore && last ? encodeViewCursor(last.updatedAt, getId(last)) : null,
  };
}

export interface QueryListRunsOptions {
  readonly caseId?: string;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly conversationId?: string;
  readonly adapter?: string;
  readonly status?: RunStatus;
  readonly threadId?: string;
  readonly detail?: 'compact' | 'full';
  readonly limit?: number;
  readonly cursor?: string;
  readonly viewer?: VisibilityViewer;
  readonly now?: string;
}

export interface CompactRunListItem {
  readonly runId: string;
  readonly caseId: string;
  readonly conversationId: string | null;
  readonly segment: number;
  readonly memberId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: string;
  readonly status: RunStatus;
  readonly reason: string | null;
  readonly activityText: string | null;
  readonly preview: string | null;
  readonly hidden: boolean;
  readonly blindPending: boolean;
  readonly updatedAt: string;
  readonly endedAt: string | null;
}

/** view='list' full 专属投影：在 RunStatusView（外部排除临时轮 threadId）上附加所属 Case 创建归属，不改动共享 RunStatusView。 */
export type FullRunListItem = (RunStatusView & { readonly threadId?: string }) & {
  readonly conversationId: string | null;
};

/** view='list'：支持 projectId / projectPath 多维度过滤、compact 6144B 缩页重算游标、外部按 threadId 过滤排除临时轮。 */
export function queryListRunsView(
  db: SqliteDatabaseLike,
  options: QueryListRunsOptions = {},
): {
  readonly asOf: string;
  readonly runs: readonly (CompactRunListItem | FullRunListItem)[];
  readonly nextCursor: string | null;
  readonly blockedBy: readonly string[];
} {
  if (options.projectId && options.projectPath) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectId 与 projectPath 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  const detail = options.detail ?? 'compact';
  const limit = normalizeViewListLimit(detail, options.limit);
  const cursor = decodeViewCursor(options.cursor);
  const viewer = options.viewer ?? 'external';
  const asOf = options.now ?? new Date().toISOString();

  const normalizedProjectPath = options.projectPath
    ? decodeLocalPathOrFileUri(options.projectPath)
    : undefined;
  const matchPaths = normalizedProjectPath
    ? resolveBoardWorkspaceMatchPaths(db, { projectPath: normalizedProjectPath })
    : [];
  const hasPathFilter = matchPaths.length > 0;
  const matchPathSet = new Set(matchPaths);

  const baseConds: string[] = [];
  const baseParams: unknown[] = [];
  if (options.caseId) {
    baseConds.push('r.case_id = ?');
    baseParams.push(options.caseId);
  }
  if (options.projectId) {
    baseConds.push('c.project_id = ?');
    baseParams.push(options.projectId);
  }
  if (options.conversationId) {
    baseConds.push('c.conversation_id = ?');
    baseParams.push(options.conversationId);
  }
  if (options.adapter) {
    baseConds.push('r.adapter = ?');
    baseParams.push(options.adapter);
  }
  if (options.status) {
    baseConds.push('r.status = ?');
    baseParams.push(options.status);
  }
  if (options.threadId) {
    baseConds.push("json_extract(r.binding_json, '$.threadId') = ?");
    baseParams.push(options.threadId);
  }

  const needsPostFilter = hasPathFilter || Boolean(options.threadId && viewer !== 'internal_gather');
  const batchSize = needsPostFilter ? Math.max(PATH_FILTER_BATCH_MIN, limit + 1) : limit + 1;
  const visibleRows: Array<Record<string, unknown>> = [];
  let scanCursor: ViewCursor | null = cursor;

  while (visibleRows.length < limit + 1) {
    const conds = [...baseConds];
    const params = [...baseParams];
    if (scanCursor) {
      conds.push('(r.updated_at < ? OR (r.updated_at = ? AND r.id > ?))');
      params.push(scanCursor.updatedAt, scanCursor.updatedAt, scanCursor.id);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const batch = db
      .prepare(
        `SELECT r.*,
                c.conversation_id AS _case_conversation_id,
                c.project_root AS _case_project_root,
                c.config_json AS _case_config_json,
                w.checkout_root AS _ws_checkout_root,
                w.lifecycle_json AS _ws_lifecycle_json
         FROM runs r
         JOIN cases c ON c.id = r.case_id
         LEFT JOIN workspaces w ON w.id = r.workspace_id
         ${where}
         ORDER BY r.updated_at DESC, r.id ASC
         LIMIT ?`,
      )
      .all(...params, batchSize) as Array<Record<string, unknown>>;

    if (batch.length === 0) break;

    for (const r of batch) {
      if (hasPathFilter) {
        const okPath = rowMatchesWorkspacePaths(
          String(r['_case_project_root']),
          (r['_case_config_json'] as string | null) ?? null,
          (r['_ws_checkout_root'] as string | null) ?? null,
          (r['_ws_lifecycle_json'] as string | null) ?? null,
          matchPathSet,
        );
        if (!okPath) continue;
      }
      const caseId = String(r['case_id']);
      if (options.threadId && viewer !== 'internal_gather') {
        const { binding, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
          case_id: caseId,
          adapter: String(r['adapter']),
          input_json: r['input_json'] as string,
          binding_json: r['binding_json'] as string,
        });
        if (isEphemeral || isIsolatedBlindSessionRun(binding, parseJsonObject(r['input_json'] as string))) {
          continue;
        }
      }
      visibleRows.push(r);
      if (visibleRows.length >= limit + 1) break;
    }

    if (batch.length < batchSize) break;
    const lastScanned = batch[batch.length - 1]!;
    scanCursor = {
      updatedAt: String(lastScanned['updated_at']),
      id: String(lastScanned['id']),
    };
  }

  const hadMoreFromDb = visibleRows.length > limit;
  const sliced = hadMoreFromDb ? visibleRows.slice(0, limit) : visibleRows;

  const mapped = sliced.map((r) => {
    const base =
      detail === 'full'
        ? queryRunStatusBaseView(db, String(r['id']), viewer)!
        : queryRunStatusRead(db, String(r['id']), viewer)!;
    const conversationId = (r['_case_conversation_id'] as string | null) ?? null;
    if (detail === 'full') {
      const fullItem: FullRunListItem = { ...base, conversationId };
      return fullItem;
    }

    const resultObj = typeof r['result_json'] === 'string' ? parseJsonObject(r['result_json']) : null;
    const rawPreview =
      typeof resultObj?.['reportPreview'] === 'string'
        ? resultObj['reportPreview']
        : typeof resultObj?.['preview'] === 'string'
          ? resultObj['preview']
          : null;
    const compactItem: CompactRunListItem = {
      runId: base.runId,
      caseId: base.caseId,
      conversationId,
      segment: base.segment,
      memberId: base.memberId,
      adapter: base.adapter,
      purpose: base.purpose,
      access: base.access,
      status: base.status,
      reason: base.reason,
      activityText: base.activityText,
      preview: rawPreview,
      hidden: false,
      blindPending: false,
      updatedAt: base.updatedAt,
      endedAt: base.endedAt,
    };
    return compactItem;
  });

  if (detail === 'compact') {
    const { kept, nextCursor } = shrinkCompactPage(mapped, hadMoreFromDb, asOf, 'runs', (item) => item.runId);
    return { asOf, runs: kept, nextCursor, blockedBy: [] };
  }

  const last = mapped[mapped.length - 1];
  return {
    asOf,
    runs: mapped,
    nextCursor: hadMoreFromDb && last ? encodeViewCursor(last.updatedAt, last.runId) : null,
    blockedBy: [],
  };
}

export interface QueryCaseListOptions {
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly conversationId?: string;
  readonly state?: CaseState;
  readonly template?: CaseTemplate;
  readonly detail?: 'compact' | 'full';
  readonly limit?: number;
  readonly cursor?: string;
  readonly now?: string;
}

export interface CompactCaseListItem {
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly projectId: string;
  readonly conversationId: string | null;
  readonly title: string;
  readonly state: CaseState;
  readonly reason: string | null;
  readonly revision: number;
  readonly segment: number;
  readonly activeRunCount: number;
  readonly unresolvedRunIds: readonly string[];
  readonly blindReviewPending: boolean;
  readonly exit: CaseStatusView['exit'];
  readonly updatedAt: string;
}

/** view='case_list'：支持 projectId / projectPath 过滤、compact 6144B 缩页重算游标（不含完整 V/Q）。 */
export function queryCaseListView(
  db: SqliteDatabaseLike,
  options: QueryCaseListOptions = {},
): {
  readonly asOf: string;
  readonly cases: readonly (CompactCaseListItem | CaseStatusView)[];
  readonly nextCursor: string | null;
  readonly blockedBy: readonly string[];
} {
  if (options.projectId && options.projectPath) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectId 与 projectPath 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  const detail = options.detail ?? 'compact';
  const limit = normalizeViewListLimit(detail, options.limit);
  const cursor = decodeViewCursor(options.cursor);
  const asOf = options.now ?? new Date().toISOString();

  const normalizedProjectPath = options.projectPath
    ? decodeLocalPathOrFileUri(options.projectPath)
    : undefined;
  const matchPaths = normalizedProjectPath
    ? resolveBoardWorkspaceMatchPaths(db, { projectPath: normalizedProjectPath })
    : [];
  const hasPathFilter = matchPaths.length > 0;
  const matchPathSet = new Set(matchPaths);

  const baseConds: string[] = [];
  const baseParams: unknown[] = [];
  if (options.projectId) {
    baseConds.push('project_id = ?');
    baseParams.push(options.projectId);
  }
  if (options.conversationId) {
    baseConds.push('conversation_id = ?');
    baseParams.push(options.conversationId);
  }
  if (options.state) {
    baseConds.push('state = ?');
    baseParams.push(options.state);
  }
  if (options.template) {
    baseConds.push('template = ?');
    baseParams.push(options.template);
  }

  const batchSize = hasPathFilter ? Math.max(PATH_FILTER_BATCH_MIN, limit + 1) : limit + 1;
  const matchedIds: string[] = [];
  let scanCursor: ViewCursor | null = cursor;

  while (matchedIds.length < limit + 1) {
    const conds = [...baseConds];
    const params = [...baseParams];
    if (scanCursor) {
      conds.push('(updated_at < ? OR (updated_at = ? AND id > ?))');
      params.push(scanCursor.updatedAt, scanCursor.updatedAt, scanCursor.id);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const batch = db
      .prepare(
        `SELECT id, updated_at, project_root, config_json
         FROM cases ${where}
         ORDER BY updated_at DESC, id ASC
         LIMIT ?`,
      )
      .all(...params, batchSize) as Array<{
      id: string;
      updated_at: string;
      project_root: string;
      config_json: string | null;
    }>;

    if (batch.length === 0) break;

    for (const c of batch) {
      if (hasPathFilter) {
        const cPaths = collectCaseCandidatePaths(c.project_root, c.config_json);
        if (!cPaths.some((f) => matchPathSet.has(f))) continue;
      }
      matchedIds.push(c.id);
      if (matchedIds.length >= limit + 1) break;
    }

    if (batch.length < batchSize) break;
    const lastScanned = batch[batch.length - 1]!;
    scanCursor = { updatedAt: lastScanned.updated_at, id: lastScanned.id };
  }

  const hadMoreFromDb = matchedIds.length > limit;
  const sliced = hadMoreFromDb ? matchedIds.slice(0, limit) : matchedIds;

  const mapped = sliced
    .map((id) => queryCaseStatusRead(db, id))
    .filter((item): item is CaseStatusView => item !== null)
    .map((full) => {
      if (detail === 'full') return full;
      const compactItem: CompactCaseListItem = {
        caseId: full.caseId,
        template: full.template,
        projectId: full.projectId,
        conversationId: full.conversationId,
        title: full.title,
        state: full.state,
        reason: full.reason,
        revision: full.revision,
        segment: full.segment,
        activeRunCount: full.activeRunCount,
        unresolvedRunIds: full.unresolvedRunIds,
        blindReviewPending: full.blindReviewPending,
        exit: full.exit,
        updatedAt: full.updatedAt,
      };
      return compactItem;
    });

  if (detail === 'compact') {
    const { kept, nextCursor } = shrinkCompactPage(mapped, hadMoreFromDb, asOf, 'cases', (item) => item.caseId);
    return { asOf, cases: kept, nextCursor, blockedBy: [] };
  }

  const last = mapped[mapped.length - 1];
  return {
    asOf,
    cases: mapped,
    nextCursor: hadMoreFromDb && last ? encodeViewCursor(last.updatedAt, last.caseId) : null,
    blockedBy: [],
  };
}

/** 单次读取 runs 行并按需组装非临时 Codex threadId 与单源 executionSummary（list(full) 与 status 共用单次查库，保持列表不附 executionSummary）。 */
function loadRunStatusProjection(
  db: SqliteDatabaseLike,
  runId: string,
  includeExecutionSummary: false,
): (RunStatusView & { readonly threadId?: string }) | null;
function loadRunStatusProjection(
  db: SqliteDatabaseLike,
  runId: string,
  includeExecutionSummary: true,
): (RunStatusView & { readonly threadId?: string; readonly executionSummary: ExecutionSummary }) | null;
function loadRunStatusProjection(
  db: SqliteDatabaseLike,
  runId: string,
  includeExecutionSummary: boolean,
):
  | (RunStatusView & { readonly threadId?: string; readonly executionSummary?: ExecutionSummary })
  | null {
  const row = db
    .prepare(
      `SELECT r.*, c.revision AS _case_revision, c.config_json AS _case_config_json
       FROM runs r
       LEFT JOIN cases c ON c.id = r.case_id
       WHERE r.id = ?`,
    )
    .get(runId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const status = mapRunRowToStatus(row);
  let workerId: string | undefined;
  let workerRevision: number | undefined;
  if (includeExecutionSummary && typeof row['_case_config_json'] === 'string') {
    const caseCfg = parseJsonObject(row['_case_config_json']);
    if (isV6WorkerCaseConfig(caseCfg)) {
      workerId = status.caseId;
      if (typeof row['_case_revision'] === 'number') {
        workerRevision = row['_case_revision'];
      }
    }
  }
  const needBinding = includeExecutionSummary || status.adapter === 'codex-gpt';
  let threadId: string | undefined;
  let executionSummary: ExecutionSummary | undefined;
  let observability: RunObservabilitySummary | undefined;

  if (needBinding) {
    const inputJson = String(row['input_json'] ?? '{}');
    const bindingJson = String(row['binding_json'] ?? '{}');
    const { binding, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
      case_id: status.caseId,
      adapter: status.adapter,
      input_json: inputJson,
      binding_json: bindingJson,
    });
    if (
      status.adapter === 'codex-gpt' &&
      !isEphemeral &&
      !isIsolatedBlindSessionRun(binding, parseJsonObject(inputJson)) &&
      typeof binding['threadId'] === 'string'
    ) {
      const trimmed = binding['threadId'].trim();
      if (trimmed.length > 0) threadId = trimmed;
    }
    if (includeExecutionSummary) {
      executionSummary = resolveExecutionSummary({
        adapter: status.adapter,
        input: parseJsonObject(inputJson),
        execution: parseJsonObject(String(row['execution_json'] ?? '{}')),
        binding,
      });
      observability = extractRunObservabilitySummary(row, binding);
    }
  }

  return {
    ...status,
    ...(workerId ? { workerId } : {}),
    ...(workerRevision !== undefined ? { workerRevision } : {}),
    ...(threadId ? { threadId } : {}),
    ...(executionSummary ? { executionSummary } : {}),
    ...(observability ?? {}),
  };
}

/** 私有基础运行状态视图：供 list(full) 复用（仅补齐非临时持久 codex-gpt 的 threadId，不附 executionSummary 与 status 观测摘要防列表膨胀）。 */
function queryRunStatusBaseView(
  db: SqliteDatabaseLike,
  runId: string,
  _viewer: VisibilityViewer = 'external',
): (RunStatusView & { readonly threadId?: string }) | null {
  return loadRunStatusProjection(db, runId, false);
}

/** view='status'：单次查库附单源 executionSummary 与轻量观测摘要；仅非临时且持久化绑定的 codex-gpt 附裁剪后 threadId（与 list 隔离防膨胀）。 */
export function queryRunStatusView(
  db: SqliteDatabaseLike,
  runId: string,
  _viewer: VisibilityViewer = 'external',
): (RunStatusView & { readonly threadId?: string; readonly executionSummary: ExecutionSummary }) | null {
  return loadRunStatusProjection(db, runId, true);
}

/** view='case_status'：独立包装层复用既有盲审可见性上下文，直接查 runs 表附带当前段在途 activeRuns 摘要，并附加同段结算权威选卷 selectedReports（不污染 case_list）。 */
export function queryCaseStatusView(
  db: SqliteDatabaseLike,
  caseId: string,
): CaseStatusView | null {
  const loaded = queryCaseStatusWithVisibilityRead(db, caseId);
  if (!loaded) return null;
  const selectedReports = resolveCaseSelectedReportsSafe(db, loaded.status, loaded.vis);
  let activeRuns: readonly ActiveRunSummary[] | undefined;
  if (loaded.status.activeRunCount > 0) {
    const activeRows = db
      .prepare(
        `SELECT id, member_id, status, activity_text, updated_at, result_json
         FROM runs
         WHERE case_id = ? AND segment = ? AND status IN ('starting', 'running', 'stopping')
         ORDER BY created_at ASC, id ASC
         LIMIT 16`,
      )
      .all(caseId, loaded.status.segment) as Array<Record<string, unknown>>;
    if (activeRows.length > 0) {
      activeRuns = activeRows.map(mapActiveRunRowToSummary);
    }
  }
  if (selectedReports === undefined && activeRuns === undefined) {
    return loaded.status;
  }
  return {
    ...loaded.status,
    ...(selectedReports !== undefined ? { selectedReports } : {}),
    ...(activeRuns !== undefined ? { activeRuns } : {}),
  };
}

/** view='detail'：完整 Run + 项目元数据（外部视图剥离生效临时轮 threadId 与 codex-thread: 键）。 */
export function queryRunDetailView(
  db: SqliteDatabaseLike,
  runId: string,
  viewer: VisibilityViewer = 'external',
): (RunDetailView & { readonly projectId: string; readonly projectRoot: string }) | null {
  const detail = queryRunDetailRead(db, runId, viewer);
  if (!detail) return null;
  const caseRow = db
    .prepare(`SELECT project_id, project_root FROM cases WHERE id = ?`)
    .get(detail.caseId) as { project_id: string; project_root: string } | undefined;
  return {
    ...detail,
    projectId: caseRow?.project_id ?? '',
    projectRoot: caseRow?.project_root ?? '',
  };
}

export {
  ARTIFACT_DEFAULT_LIMIT,
  ARTIFACT_MAX_LIMIT,
  ARTIFACT_MIN_LIMIT,
  queryArtifactView,
  queryCaseDetailRead as queryCaseDetailView,
  queryProjectsView,
  queryReconcileTargetRead,
  queryRequestRead as queryRequestView,
  resolveCaseSelectedReportsSafe,
  workspaceMatchesPathSet,
  type CaseDetailReadOptions,
  type CaseDetailView,
  type CaseStatusView,
  type ProjectsViewResult,
  type QueryArtifactInput,
  type QueryArtifactViewResult,
  type QueryProjectsViewOptions,
  type RequestQueryView,
};
