// packages/store/src/queries-views.ts — 10 视图完整存储层投影（6144B compact 缩页、artifact 读盘前盲审拦截、projects/reconcile）

import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  type CaseState,
  type CaseTemplate,
  type RunStatus,
} from '@ovsr/protocol';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import {
  buildBlindVisibilityContext,
  checkArtifactBlindBlock,
  filterRunStatusForViewer,
  type BlindVisibilityContext,
  type VisibilityViewer,
} from './visibility.ts';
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
export const LIST_MAX_LIMIT = 50 as const;
export const ARTIFACT_DEFAULT_LIMIT = 4096 as const;
export const ARTIFACT_MIN_LIMIT = 4 as const;
export const ARTIFACT_MAX_LIMIT = 65536 as const;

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

/** 将 UTF-8 字符串按最大字节数安全截断，绝不拆断多字节字符。 */
function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  const end = alignUtf8End(buf, 0, Math.max(0, maxBytes));
  return buf.subarray(0, end).toString('utf8');
}

/** 回退到 UTF-8 码点边界：若 buf[rawEnd] 为续字节 (10xxxxxx)，向前退回至起始字节。 */
function alignUtf8End(buf: Buffer, start: number, rawEnd: number): number {
  if (rawEnd >= buf.byteLength || rawEnd <= start) return rawEnd;
  let end = rawEnd;
  while (end > start && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return end > start ? end : rawEnd;
}

/** 按 6144B 字节预算对 compact 列表缩页，并在截断时基于最后保留项重算游标；首项超限时安全裁剪其展示字段。 */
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
      // 首项自身超 6144B：按 UTF-8 安全裁剪 title / preview / activityText 直至整页严格 <= 6144B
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
  readonly projectId?: string;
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

/** view='list'：支持多维度过滤、compact 6144B 缩页重算游标、盲审过滤。 */
export function queryListRunsView(
  db: SqliteDatabaseLike,
  options: QueryListRunsOptions = {},
): {
  readonly asOf: string;
  readonly runs: readonly (CompactRunListItem | RunStatusView)[];
  readonly nextCursor: string | null;
  readonly blockedBy: readonly string[];
} {
  const detail = options.detail ?? 'compact';
  const limit = normalizeViewListLimit(detail, options.limit);
  const cursor = decodeViewCursor(options.cursor);
  const viewer = options.viewer ?? 'external';
  const asOf = options.now ?? new Date().toISOString();

  const conds: string[] = [];
  const params: unknown[] = [];
  if (options.projectId) {
    conds.push('c.project_id = ?');
    params.push(options.projectId);
  }
  if (options.conversationId) {
    conds.push('c.conversation_id = ?');
    params.push(options.conversationId);
  }
  if (options.adapter) {
    conds.push('r.adapter = ?');
    params.push(options.adapter);
  }
  if (options.status) {
    conds.push('r.status = ?');
    params.push(options.status);
  }
  if (options.threadId) {
    conds.push("json_extract(r.binding_json, '$.threadId') = ?");
    params.push(options.threadId);
  }
  if (cursor) {
    conds.push('(r.updated_at < ? OR (r.updated_at = ? AND r.id > ?))');
    params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }

  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  // 当按 threadId 过滤且为外部视角时，必须排除被盲审隐藏的 Run，彻底杜绝 threadId 侧信道探测
  const fetchLimit = options.threadId && viewer !== 'internal_gather' ? limit * 4 + 20 : limit + 1;
  const rows = db
    .prepare(
      `SELECT r.* FROM runs r
       JOIN cases c ON c.id = r.case_id
       ${where}
       ORDER BY r.updated_at DESC, r.id ASC
       LIMIT ?`,
    )
    .all(...params, fetchLimit) as Array<Record<string, unknown>>;

  const visCache = new Map<string, BlindVisibilityContext>();
  const visibleRows: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const caseId = String(r['case_id']);
    let ctx = visCache.get(caseId);
    if (!ctx) {
      ctx = buildBlindVisibilityContext(db, caseId);
      visCache.set(caseId, ctx);
    }
    if (options.threadId && viewer !== 'internal_gather' && ctx.hiddenRunIds.has(String(r['id']))) {
      continue;
    }
    visibleRows.push(r);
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
    if (detail === 'full') return filtered;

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

/** view='case_list'：支持过滤、compact 6144B 缩页重算游标（不含完整 V/Q）。 */
export function queryCaseListView(
  db: SqliteDatabaseLike,
  options: QueryCaseListOptions = {},
): {
  readonly asOf: string;
  readonly cases: readonly (CompactCaseListItem | CaseStatusView)[];
  readonly nextCursor: string | null;
  readonly blockedBy: readonly string[];
} {
  const detail = options.detail ?? 'compact';
  const limit = normalizeViewListLimit(detail, options.limit);
  const cursor = decodeViewCursor(options.cursor);
  const asOf = options.now ?? new Date().toISOString();

  const conds: string[] = [];
  const params: unknown[] = [];
  if (options.projectId) {
    conds.push('project_id = ?');
    params.push(options.projectId);
  }
  if (options.conversationId) {
    conds.push('conversation_id = ?');
    params.push(options.conversationId);
  }
  if (options.state) {
    conds.push('state = ?');
    params.push(options.state);
  }
  if (options.template) {
    conds.push('template = ?');
    params.push(options.template);
  }
  if (cursor) {
    conds.push('(updated_at < ? OR (updated_at = ? AND id > ?))');
    params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }

  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT id FROM cases ${where} ORDER BY updated_at DESC, id ASC LIMIT ?`)
    .all(...params, limit + 1) as Array<{ id: string }>;

  const hadMoreFromDb = rows.length > limit;
  const sliced = hadMoreFromDb ? rows.slice(0, limit) : rows;

  const mapped = sliced
    .map((r) => queryCaseStatusRead(db, r.id))
    .filter((item): item is CaseStatusView => item !== null)
    .map((full) => {
      if (detail === 'full') return full;
      const compactItem: CompactCaseListItem = {
        caseId: full.caseId,
        template: full.template,
        projectId: full.projectId,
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

/** view='projects'：projects[] + workspaces[]，includeActivity 附计数统计，includeWorkers 透传外部快照。 */
export function queryProjectsView(
  db: SqliteDatabaseLike,
  options?: {
    readonly includeActivity?: boolean;
    readonly includeWorkers?: boolean;
    readonly workersSnapshot?: Readonly<Record<string, unknown>>;
    readonly worktreeBuffer?: Readonly<Record<string, unknown>>;
    readonly now?: string;
  },
): {
  readonly projects: readonly ProjectSummaryView[];
  readonly workspaces: readonly WorkspaceView[];
  readonly asOf?: string;
  readonly activeRuns?: number;
  readonly activeCases?: number;
  readonly waitingCases?: number;
  readonly worktreeCount?: number;
  readonly worktreeBuffer?: Readonly<Record<string, unknown>>;
  readonly workers?: Readonly<Record<string, unknown>>;
} {
  const projects = listProjectsRead(db);
  const wsRows = db
    .prepare(`SELECT * FROM workspaces ORDER BY updated_at DESC, id ASC`)
    .all() as Array<Record<string, unknown>>;
  const workspaces: WorkspaceView[] = wsRows.map((row) => ({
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

  let activityExtra: Record<string, unknown> = {};
  if (options?.includeActivity) {
    const counts = getActivityCountsRead(db);
    const worktreeCount = workspaces.filter((w) => w.kind === 'worktree').length;
    activityExtra = {
      asOf: options.now ?? new Date().toISOString(),
      activeRuns: counts.activeRuns,
      activeCases: counts.activeCases,
      waitingCases: counts.waitingCases,
      worktreeCount,
      worktreeBuffer: options.worktreeBuffer ?? { total: worktreeCount },
    };
  }

  return {
    projects,
    workspaces,
    ...activityExtra,
    ...(options?.includeWorkers && options.workersSnapshot ? options.workersSnapshot : {}),
  };
}

export interface QueryArtifactInput {
  readonly runId?: string;
  readonly postId?: number;
  readonly kind?: 'report' | 'diff';
  readonly offset?: number;
  readonly limit?: number;
  readonly viewer?: VisibilityViewer;
  /** 可选自定义磁盘读取器（用于测试验证盲审拦截绝不触发读盘）。 */
  readonly readFileBytes?: (filePath: string) => Uint8Array;
}

export interface QueryArtifactViewResult {
  readonly runId: string | null;
  readonly postId: number | null;
  readonly kind: 'report' | 'diff';
  readonly content: string | null;
  readonly offset: number | null;
  readonly nextOffset: number | null;
  readonly totalBytes: number | null;
  readonly hasMore: boolean;
  readonly hidden: boolean;
  readonly blindPending: boolean;
  readonly reason: string | null;
}

/**
 * view='artifact'：支持 runId 或 postId 二选一、UTF-8 字节分页（offset 默认 0、limit 默认 4096、范围 4..65536）；
 * 严守硬不变量：在磁盘读取前先经单一盲审过滤器拦截，屏蔽态绝不触发文件 I/O！
 */
export function queryArtifactView(
  db: SqliteDatabaseLike,
  input: QueryArtifactInput,
): QueryArtifactViewResult {
  const hasRunId = typeof input.runId === 'string' && input.runId.trim().length > 0;
  const hasPostId = typeof input.postId === 'number';
  if (hasRunId === hasPostId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'artifact 查询必须且仅能提供 runId 或 postId 之一。', {
      reason: 'invalid_artifact_selector',
    });
  }
  const kind = input.kind ?? 'report';
  if (kind !== 'report' && kind !== 'diff') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效 artifact kind：${String(kind)}`);
  }
  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'artifact.offset 必须为非负整数。');
  }
  const limit = input.limit ?? ARTIFACT_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < ARTIFACT_MIN_LIMIT || limit > ARTIFACT_MAX_LIMIT) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `artifact.limit 必须为 ${ARTIFACT_MIN_LIMIT}–${ARTIFACT_MAX_LIMIT} 的整数。`,
    );
  }
  const viewer = input.viewer ?? 'external';

  let caseId: string;
  let resolvedRunId: string | null = null;
  let resolvedPostId: number | null = null;
  let filePath: string | null = null;

  if (hasRunId) {
    const runId = input.runId!.trim();
    const row = db
      .prepare(`SELECT id, case_id, result_json FROM runs WHERE id = ?`)
      .get(runId) as { id: string; case_id: string; result_json: string | null } | undefined;
    if (!row) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`);
    caseId = row.case_id;
    resolvedRunId = row.id;
    const res = parseJsonObject(row.result_json);
    if (kind === 'diff') {
      filePath = typeof res['diffPath'] === 'string' ? res['diffPath'] : null;
    } else {
      filePath =
        typeof res['reportPath'] === 'string'
          ? res['reportPath']
          : typeof res['artifactPath'] === 'string'
            ? res['artifactPath']
            : null;
    }
  } else {
    const postId = input.postId!;
    if (!Number.isSafeInteger(postId) || postId < 1) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'artifact.postId 必须为正整数。');
    }
    const row = db
      .prepare(`SELECT id, case_id, source_run_id, payload_json FROM posts WHERE id = ?`)
      .get(postId) as { id: number; case_id: string; source_run_id: string | null; payload_json: string } | undefined;
    if (!row) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到帖子：${postId}`);
    caseId = row.case_id;
    resolvedPostId = row.id;
    resolvedRunId = row.source_run_id;
    const payload = parseJsonObject(row.payload_json);
    if (kind === 'diff') {
      filePath = typeof payload['diffPath'] === 'string' ? payload['diffPath'] : null;
    } else {
      filePath =
        typeof payload['reportPath'] === 'string'
          ? payload['reportPath']
          : typeof payload['artifactPath'] === 'string'
            ? payload['artifactPath']
            : null;
    }
    if (!filePath && resolvedRunId) {
      const rRow = db.prepare(`SELECT result_json FROM runs WHERE id = ?`).get(resolvedRunId) as
        | { result_json: string | null }
        | undefined;
      const rObj = parseJsonObject(rRow?.result_json);
      if (kind === 'diff') {
        filePath = typeof rObj['diffPath'] === 'string' ? rObj['diffPath'] : null;
      } else {
        filePath =
          typeof rObj['reportPath'] === 'string'
            ? rObj['reportPath']
            : typeof rObj['artifactPath'] === 'string'
              ? rObj['artifactPath']
              : null;
      }
    }
  }

  // 磁盘读取前强制盲审拦截！
  const vis = buildBlindVisibilityContext(db, caseId);
  const blocked = checkArtifactBlindBlock(vis, { runId: resolvedRunId, postId: resolvedPostId }, viewer);
  if (blocked) {
    return {
      runId: resolvedRunId,
      postId: resolvedPostId,
      kind,
      content: null,
      offset: null,
      nextOffset: null,
      totalBytes: null,
      hasMore: false,
      hidden: true,
      blindPending: true,
      reason: blocked.reason,
    };
  }

  if (!filePath) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到 ${kind} 产物路径。`, {
      reason: 'artifact_not_found',
    });
  }

  const reader = input.readFileBytes ?? ((p: string) => fs.readFileSync(p));
  const buf = Buffer.from(reader(filePath));
  const totalBytes = buf.byteLength;
  const start = Math.min(offset, totalBytes);
  const rawEnd = Math.min(start + limit, totalBytes);
  // 对齐 UTF-8 码点边界，避免将多字节字符拆断产生 U+FFFD 乱码（limit >= 4 保证必能推进）
  const end = alignUtf8End(buf, start, rawEnd);
  const slice = buf.subarray(start, end);
  const hasMore = end < totalBytes;

  return {
    runId: resolvedRunId,
    postId: resolvedPostId,
    kind,
    content: slice.toString('utf8'),
    offset: start,
    nextOffset: hasMore ? end : null,
    totalBytes,
    hasMore,
    hidden: false,
    blindPending: false,
    reason: null,
  };
}

/** view='reconcile' 读侧目标核验：仅持久化且已有线程绑定的 codex-gpt 允许对账；未公开盲审隐藏 Run 严禁对外泄漏 threadId/turnId。 */
export function queryReconcileTargetRead(
  db: SqliteDatabaseLike,
  runId: string,
  viewer: VisibilityViewer = 'external',
): {
  readonly runId: string;
  readonly caseId: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly status: RunStatus;
  readonly hiddenByBlind: boolean;
  readonly cwd: string;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly input: Readonly<Record<string, unknown>>;
} {
  const row = db
    .prepare(
      `SELECT r.id, r.case_id, r.adapter, r.status, r.turn_id, r.input_json, r.binding_json,
              c.project_root, w.checkout_root, w.lifecycle_json
       FROM runs r
       JOIN cases c ON c.id = r.case_id
       LEFT JOIN workspaces w ON w.id = r.workspace_id
       WHERE r.id = ?`,
    )
    .get(runId) as
    | {
        id: string; case_id: string; adapter: string; status: RunStatus;
        turn_id: string | null; input_json: string; binding_json: string;
        project_root: string; checkout_root: string | null; lifecycle_json: string | null;
      }
    | undefined;
  if (!row) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`);

  const vis = buildBlindVisibilityContext(db, row.case_id);
  const hiddenByBlind = vis.hiddenRunIds.has(row.id);
  if (hiddenByBlind && viewer !== 'internal_gather') {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `运行 ${runId} 处于未公开盲审屏蔽状态，禁止对外读取线程关联进行 reconcile。`,
      { reason: 'blind_review_pending' },
    );
  }
  if (row.adapter !== 'codex-gpt') {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, 'reconcile 仅支持持久化 codex-gpt 运行。', {
      reason: 'reconcile_unsupported_adapter',
    });
  }
  const inp = parseJsonObject(row.input_json);
  const { binding, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, row);
  if (isEphemeral) {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, 'reconcile 仅支持非临时（persistent）codex-gpt 运行。', {
      reason: 'reconcile_ephemeral_unsupported',
    });
  }
  const threadId = typeof binding['threadId'] === 'string' ? binding['threadId'].trim() : '';
  if (!threadId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `运行 ${runId} 尚未绑定外部 threadId，无法 reconcile。`, {
      reason: 'thread_not_bound',
    });
  }
  const bindingTurnId =
    typeof binding['turnId'] === 'string' && binding['turnId'].trim().length > 0
      ? binding['turnId'].trim()
      : null;
  const lc = row.lifecycle_json ? parseJsonObject(row.lifecycle_json) : {};
  const cwd =
    typeof lc['worktreeCwd'] === 'string' && lc['worktreeCwd'].length > 0
      ? lc['worktreeCwd']
      : (row.checkout_root ?? row.project_root);

  return {
    runId: row.id,
    caseId: row.case_id,
    threadId,
    turnId: bindingTurnId ?? row.turn_id,
    status: row.status,
    hiddenByBlind,
    cwd,
    binding,
    input: inp,
  };
}

export {
  queryCaseDetailRead as queryCaseDetailView,
  queryCaseStatusRead as queryCaseStatusView,
  queryRequestRead as queryRequestView,
  type CaseDetailReadOptions,
  type CaseDetailView,
  type CaseStatusView,
  type RequestQueryView,
};
