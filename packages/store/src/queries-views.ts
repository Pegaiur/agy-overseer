// packages/store/src/queries-views.ts — 10 视图完整存储层投影（6144B compact 缩页、projectPath 筛选与 projects/list/case_list/status/detail）

import {
  ContractError,
  ERROR_CODES,
  QUERY_VIEW_LIMIT_BOUNDS,
  type CaseState,
  type CaseTemplate,
  type RunStatus,
} from '@ovsr/protocol';
import { decodeLocalPathOrFileUri, realpathSafe } from '@ovsr/platform';
import {
  collectCaseCandidatePaths,
  decodeAndFoldBoardPath,
  resolveBoardWorkspaceMatchPaths,
  rowMatchesWorkspacePaths,
} from './board-cursor.ts';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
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
import {
  buildBlindVisibilityContext,
  filterRunStatusForViewer,
  type BlindVisibilityContext,
  type VisibilityViewer,
} from './visibility.ts';
import { mergeProjectGroupsByRoot } from './workspace-lookup.ts';
import {
  getActivityCountsRead,
  listProjectsRead,
  queryCaseDetailRead,
  queryCaseStatusRead,
  queryRequestRead,
  queryRunDetailRead,
  queryRunStatusRead,
  type CaseDetailReadOptions,
  type CaseDetailView,
  type CaseStatusView,
  type ProjectSummaryView,
  type RequestQueryView,
  type RunDetailView,
  type RunStatusView,
  type WorkspaceView,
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

/** view='list' full 专属投影：在盲审过滤后的 RunStatusView 上附加所属 Case 创建归属，不改动共享 RunStatusView。 */
export type FullRunListItem = (RunStatusView & { readonly threadId?: string }) & {
  readonly conversationId: string | null;
};

/** view='list'：支持 projectId / projectPath 多维度过滤、compact 6144B 缩页重算游标、盲审过滤。 */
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
  const visCache = new Map<string, BlindVisibilityContext>();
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
      let ctx = visCache.get(caseId);
      if (!ctx) {
        ctx = buildBlindVisibilityContext(db, caseId);
        visCache.set(caseId, ctx);
      }
      if (options.threadId && viewer !== 'internal_gather') {
        if (ctx.hiddenRunIds.has(String(r['id']))) continue;
        const { isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
          case_id: caseId,
          adapter: String(r['adapter']),
          input_json: r['input_json'] as string,
          binding_json: r['binding_json'] as string,
        });
        if (isEphemeral) continue;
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
    const caseId = String(r['case_id']);
    let ctx = visCache.get(caseId);
    if (!ctx) {
      ctx = buildBlindVisibilityContext(db, caseId);
      visCache.set(caseId, ctx);
    }
    const base =
      detail === 'full'
        ? queryRunStatusView(db, String(r['id']), viewer)!
        : queryRunStatusRead(db, String(r['id']), viewer)!;
    const filtered = filterRunStatusForViewer(base, ctx, viewer);
    const conversationId = (r['_case_conversation_id'] as string | null) ?? null;
    if (detail === 'full') {
      const fullItem: FullRunListItem = { ...filtered, conversationId };
      return fullItem;
    }

    const resultObj = typeof r['result_json'] === 'string' ? parseJsonObject(r['result_json']) : null;
    const rawPreview =
      typeof resultObj?.['reportPreview'] === 'string'
        ? resultObj['reportPreview']
        : typeof resultObj?.['preview'] === 'string'
          ? resultObj['preview']
          : null;
    const isHidden = filtered.hidden === true;
    const compactItem: CompactRunListItem = {
      runId: filtered.runId,
      caseId: filtered.caseId,
      conversationId,
      segment: filtered.segment,
      memberId: filtered.memberId,
      adapter: filtered.adapter,
      purpose: filtered.purpose,
      access: filtered.access,
      status: filtered.status,
      reason: filtered.reason,
      activityText: filtered.activityText,
      preview: isHidden ? null : rawPreview,
      hidden: isHidden,
      blindPending: filtered.blindPending === true,
      updatedAt: filtered.updatedAt,
      endedAt: filtered.endedAt,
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

/** view='status'：仅可见、非盲审、非临时且持久化绑定的 codex-gpt 附裁剪后 threadId（旧持久 single 剥离历史误标）。 */
export function queryRunStatusView(
  db: SqliteDatabaseLike,
  runId: string,
  viewer: VisibilityViewer = 'external',
): (RunStatusView & { readonly threadId?: string }) | null {
  const status = queryRunStatusRead(db, runId, viewer);
  if (!status) return null;
  if (status.hidden || status.blindPending || status.adapter !== 'codex-gpt') return status;
  const row = db
    .prepare(`SELECT case_id, adapter, input_json, binding_json FROM runs WHERE id = ?`)
    .get(runId) as { case_id: string; adapter: string; input_json: string; binding_json: string } | undefined;
  if (!row) return status;
  const { binding, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, row);
  if (isEphemeral) return status;
  const rawTid = typeof binding['threadId'] === 'string' ? binding['threadId'].trim() : '';
  return rawTid.length > 0 ? { ...status, threadId: rawTid } : status;
}

/** view='detail'：经盲审过滤的完整 Run + 项目元数据。 */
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

function workspaceMatchesPathSet(w: WorkspaceView, matchSet: ReadonlySet<string>): boolean {
  if (matchSet.has(decodeAndFoldBoardPath(w.checkoutRoot))) return true;
  if (
    typeof w.lifecycle['sourceCheckoutRoot'] === 'string' &&
    w.lifecycle['sourceCheckoutRoot'].length > 0 &&
    matchSet.has(decodeAndFoldBoardPath(w.lifecycle['sourceCheckoutRoot']))
  ) {
    return true;
  }
  if (
    typeof w.lifecycle['worktreeCwd'] === 'string' &&
    w.lifecycle['worktreeCwd'].length > 0 &&
    matchSet.has(decodeAndFoldBoardPath(w.lifecycle['worktreeCwd']))
  ) {
    return true;
  }
  return false;
}

/** view='projects'：projects[] + workspaces[]，支持按 projectPath 筛选、includeActivity 附计数统计与 includeWorkers 快照。 */
export function queryProjectsView(
  db: SqliteDatabaseLike,
  options?: {
    readonly projectId?: string;
    readonly projectPath?: string;
    readonly includeActivity?: boolean;
    readonly includeWorkers?: boolean;
    readonly workersSnapshot?: Readonly<Record<string, unknown>>;
    readonly worktreeBuffer?: Readonly<Record<string, unknown>>;
    readonly now?: string;
  },
): {
  readonly projects: readonly ProjectSummaryView[];
  readonly workspaces: readonly WorkspaceView[];
  readonly focusPath?: string;
  readonly asOf?: string;
  readonly activeRuns?: number;
  readonly activeCases?: number;
  readonly waitingCases?: number;
  readonly worktreeCount?: number;
  readonly worktreeBuffer?: Readonly<Record<string, unknown>>;
  readonly workers?: Readonly<Record<string, unknown>>;
} {
  let projectGroups = mergeProjectGroupsByRoot(listProjectsRead(db));
  const wsRows = db
    .prepare(`SELECT * FROM workspaces ORDER BY updated_at DESC, id ASC`)
    .all() as Array<Record<string, unknown>>;
  let workspaces: WorkspaceView[] = wsRows.map((row) => ({
    id: String(row['id']),
    checkoutKey: String(row['checkout_key']),
    checkoutRoot: String(row['checkout_root']),
    repoKey: String(row['repo_key']),
    kind: String(row['kind']),
    baseCommit: (row['base_commit'] as string | null) ?? null,
    ownerCaseId: (row['owner_case_id'] as string | null) ?? null,
    writerRunId: (row['writer_run_id'] as string | null) ?? null,
    lifecycle: parseJsonObject(row['lifecycle_json'] as string),
  }));

  let focusPath: string | undefined;
  let matchSet: ReadonlySet<string> | null = null;
  if (options?.projectPath) {
    const localPath = decodeLocalPathOrFileUri(options.projectPath);
    focusPath = realpathSafe(localPath);
    const matchPaths = resolveBoardWorkspaceMatchPaths(db, { projectPath: localPath });
    matchSet = new Set(matchPaths);
    projectGroups = projectGroups.filter((g) =>
      matchSet!.has(decodeAndFoldBoardPath(g.summary.projectRoot)),
    );
    workspaces = workspaces.filter((w) => workspaceMatchesPathSet(w, matchSet!));
  } else if (options?.projectId) {
    const targetPid = options.projectId;
    projectGroups = projectGroups.filter(
      (g) => g.summary.projectId === targetPid || g.memberProjectIds.has(targetPid),
    );
    const matchPaths = resolveBoardWorkspaceMatchPaths(db, { projectId: targetPid });
    matchSet = new Set(matchPaths);
    workspaces =
      matchPaths.length > 0
        ? workspaces.filter((w) => workspaceMatchesPathSet(w, matchSet!))
        : [];
  }
  const projects: ProjectSummaryView[] = projectGroups.map((g) => g.summary);

  let activityExtra: Record<string, unknown> = {};
  if (options?.includeActivity) {
    let activeRuns = 0;
    let activeCases = 0;
    let waitingCases = 0;
    if (matchSet) {
      const caseRows = db
        .prepare(`SELECT id, state, project_root, config_json FROM cases WHERE state IN ('running', 'waiting')`)
        .all() as Array<{ id: string; state: string; project_root: string; config_json: string | null }>;
      for (const c of caseRows) {
        if (collectCaseCandidatePaths(c.project_root, c.config_json).some((f) => matchSet!.has(f))) {
          if (c.state === 'running') activeCases += 1;
          else if (c.state === 'waiting') waitingCases += 1;
        }
      }
      const runRows = db
        .prepare(
          `SELECT r.id, c.project_root, c.config_json, w.checkout_root, w.lifecycle_json
           FROM runs r
           JOIN cases c ON c.id = r.case_id
           LEFT JOIN workspaces w ON w.id = r.workspace_id
           WHERE r.status IN ('starting', 'running', 'stopping')`,
        )
        .all() as Array<{
        id: string;
        project_root: string;
        config_json: string | null;
        checkout_root: string | null;
        lifecycle_json: string | null;
      }>;
      for (const r of runRows) {
        if (
          rowMatchesWorkspacePaths(
            r.project_root,
            r.config_json,
            r.checkout_root,
            r.lifecycle_json,
            matchSet,
          )
        ) {
          activeRuns += 1;
        }
      }
    } else {
      const counts = getActivityCountsRead(db);
      activeRuns = counts.activeRuns;
      activeCases = counts.activeCases;
      waitingCases = counts.waitingCases;
    }

    const worktreeCount = workspaces.filter((w) => w.kind === 'worktree').length;
    activityExtra = {
      asOf: options.now ?? new Date().toISOString(),
      activeRuns,
      activeCases,
      waitingCases,
      worktreeCount,
      worktreeBuffer: options.worktreeBuffer ?? {
        total: worktreeCount,
        ...(focusPath ? { focusPath } : {}),
      },
    };
  }

  return {
    projects,
    workspaces,
    ...(focusPath ? { focusPath } : {}),
    ...activityExtra,
    ...(options?.includeWorkers && options.workersSnapshot ? options.workersSnapshot : {}),
  };
}

export {
  ARTIFACT_DEFAULT_LIMIT,
  ARTIFACT_MAX_LIMIT,
  ARTIFACT_MIN_LIMIT,
  queryArtifactView,
  queryCaseDetailRead as queryCaseDetailView,
  queryCaseStatusRead as queryCaseStatusView,
  queryReconcileTargetRead,
  queryRequestRead as queryRequestView,
  type CaseDetailReadOptions,
  type CaseDetailView,
  type CaseStatusView,
  type QueryArtifactInput,
  type QueryArtifactViewResult,
  type RequestQueryView,
};
