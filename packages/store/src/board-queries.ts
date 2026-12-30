// packages/store/src/board-queries.ts — Store 看板双游标 Keyset 分页（listBoard）与看板详情查询

import {
  CANONICAL_DRIVER_IDS,
  CASE_STATES,
  ContractError,
  ERROR_CODES,
  RUN_STATUSES,
  type BoardActiveWorkerSummary,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
  type BoardWorkspaceProjection,
  type CaseState,
  type CaseTemplate,
  type PostKind,
  type RunStatus,
} from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri } from '@ovsr/platform';
import {
  computeBoardCounts,
  matchesBoardCasePathFilter,
  matchesBoardRunPostFilter,
} from './board-counts.ts';
import {
  BOARD_MAX_CURSOR_LENGTH,
  computeBoardFilterHash,
  decodeAndVerifyBoardCursor,
  encodeBoardCursor,
  resolveBoardWorkspaceMatchPaths,
  type BoardCursorPayload,
} from './board-cursor.ts';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import {
  normalizeCaseConfigOnRead,
  normalizeDeliveryPayloadOnRead,
} from './legacy-payloads.ts';

export {
  BOARD_MAX_CURSOR_LENGTH,
  computeBoardFilterHash,
  decodeAndFoldBoardPath,
  decodeAndVerifyBoardCursor,
  encodeBoardCursor,
  foldStoredBoardPath,
  resolveBoardWorkspaceMatchPaths,
  type BoardCursorPayload,
} from './board-cursor.ts';
import {
  buildTriggerRunMapFromRows,
  projectCompactCasesBatch,
} from './board-exit-projection.ts';
import {
  mapBoardWorkspaceRow,
  projectBoardRun,
  projectCompactCase,
  projectEmbeddedCaseRun,
  type WorktreeRetentionVerifier,
} from './board-projection.ts';
import type { PostView } from './queries-types.ts';
import { queryBoardActiveWorkersRead } from './queries-workers.ts';
import { parseReturnHolds } from './return-holds.ts';
import {
  buildBlindVisibilityContext,
  buildBlindVisibilityContextBatch,
  sanitizeCaseConfigForExternal,
  sanitizeControlPayloadForExternal,
  sanitizeMemberForExternal,
  type BlindVisibilityContext,
  type VisibilityViewer,
} from './visibility.ts';

export const BOARD_DEFAULT_LIMIT = 30 as const;
export const BOARD_MIN_LIMIT = 1 as const;
export const BOARD_MAX_LIMIT = 50 as const;
const PATH_FILTER_BATCH_MIN = 64;

const RUN_STATUS_SET: ReadonlySet<string> = new Set(RUN_STATUSES);
const CASE_STATE_SET: ReadonlySet<string> = new Set(CASE_STATES);
const VALID_ADAPTERS: ReadonlySet<string> = new Set(CANONICAL_DRIVER_IDS);

export interface ListBoardOptions {
  readonly scope?: 'all' | 'conversation';
  readonly conversationId?: string | null;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly workspaceMatchPaths?: readonly string[];
  readonly adapter?: string;
  readonly threadId?: string;
  readonly status?: string;
  readonly cursor?: string;
  readonly casesCursor?: string;
  readonly limit?: number;
  readonly runsDir?: string;
  readonly now?: string;
  readonly includeActiveWorkers?: boolean;
}

export interface ListBoardResult {
  readonly asOf: string;
  readonly runs: readonly BoardRunProjection[];
  readonly cases: readonly BoardCompactCaseProjection[];
  readonly activeWorkers: readonly BoardActiveWorkerSummary[];
  readonly nextCursor: string | null;
  readonly casesNextCursor: string | null;
  readonly activeRunCount: number;
  readonly activeCaseCount: number;
  readonly waitingCaseCount: number;
  readonly unresolvedUnknownCount: number;
  readonly totalRunCount: number;
  readonly totalCaseCount: number;
  readonly blockedBy: readonly string[];
}

export interface BoardRunDetailResult extends BoardRunProjection {
  readonly projectRoot: string;
  readonly caseState: CaseState;
  readonly workspace: BoardWorkspaceProjection | null;
}

export interface BoardCaseDetailResult extends BoardCompactCaseProjection {
  readonly id: string;
  readonly brief: string;
  readonly actorSubject: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly members: readonly Record<string, unknown>[];
  readonly returnHolds: Readonly<Record<string, number>>;
  readonly currentV: number;
  readonly currentQ: number;
  readonly posts: readonly PostView[];
  readonly runs: readonly Record<string, unknown>[];
  readonly workspaces: readonly BoardWorkspaceProjection[];
}

/**
 * 看板双游标分页查询（listBoard）：
 * - Run 侧 cursor -> nextCursor，Case 侧 casesCursor -> casesNextCursor，两侧独立各取 limit（默认 30，1..50）；
 * - 两侧均按 updated_at DESC, id ASC Keyset 排序，带路径/线程可见性过滤时分批扫描（每批 >= 64）；
 * - 页级合并两侧 Case ID 批量读取 BlindVisibilityContext，避免逐行重复扫描。
 */
export function listBoardRead(
  db: SqliteDatabaseLike,
  options: ListBoardOptions = {},
): ListBoardResult {
  const scope = options.scope ?? 'all';
  if (scope !== 'all' && scope !== 'conversation') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 board scope：${String(scope)}`);
  }
  if (options.projectId && options.projectPath) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectId 与 projectPath 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  const validatedProjectPath =
    options.projectPath !== undefined
      ? assertAbsoluteLocalPathOrFileUri(options.projectPath, 'projectPath')
      : undefined;
  const limit = options.limit ?? BOARD_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < BOARD_MIN_LIMIT || limit > BOARD_MAX_LIMIT) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `看板分页 limit 必须为 ${BOARD_MIN_LIMIT}–${BOARD_MAX_LIMIT} 的整数。`,
    );
  }
  if (options.adapter !== undefined && !VALID_ADAPTERS.has(options.adapter)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 adapter：${options.adapter}`);
  }
  if (
    options.threadId !== undefined &&
    (typeof options.threadId !== 'string' ||
      options.threadId.length < 1 ||
      options.threadId.length > 128)
  ) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'threadId 长度必须为 1–128 字符。');
  }

  let runStatus: RunStatus | null = null;
  let caseState: CaseState | null = null;
  if (options.status !== undefined) {
    const isRun = RUN_STATUS_SET.has(options.status);
    const isCase = CASE_STATE_SET.has(options.status);
    if (!isRun && !isCase) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 status 筛选值：${options.status}`);
    }
    if (isRun) runStatus = options.status as RunStatus;
    if (isCase) caseState = options.status as CaseState;
  }

  const effectiveConversationId =
    scope === 'conversation' &&
    typeof options.conversationId === 'string' &&
    options.conversationId.trim().length > 0
      ? options.conversationId.trim()
      : null;
  const effectiveScope: 'all' | 'conversation' =
    effectiveConversationId !== null ? 'conversation' : 'all';

  const workspaceMatchPaths = resolveBoardWorkspaceMatchPaths(db, {
    projectId: options.projectId,
    projectPath: validatedProjectPath,
    explicitMatchPaths: options.workspaceMatchPaths,
  });
  const hasPathFilter = workspaceMatchPaths.length > 0;
  const matchPathSet = new Set(workspaceMatchPaths);
  const effectiveProjectId = !hasPathFilter && options.projectId ? options.projectId : null;

  const runFilterHash = computeBoardFilterHash({
    board: true,
    scope: effectiveScope,
    conversationId: effectiveConversationId,
    projectId: options.projectId ?? null,
    workspaceMatchPaths,
    adapter: options.adapter ?? null,
    threadId: options.threadId ?? null,
    status: runStatus,
  });
  const caseFilterHash = computeBoardFilterHash({
    boardCases: true,
    scope: effectiveScope,
    conversationId: effectiveConversationId,
    projectId: options.projectId ?? null,
    workspaceMatchPaths,
    state: caseState,
  });

  const runCursor = decodeAndVerifyBoardCursor(options.cursor, runFilterHash, 'cursor');
  const caseCursor = decodeAndVerifyBoardCursor(options.casesCursor, caseFilterHash, 'casesCursor');
  const asOf = options.now ?? new Date().toISOString();

  const visCache = new Map<string, BlindVisibilityContext>();
  const ensureBatchVis = (
    caseIds: Iterable<string>,
    caseStatesById?: ReadonlyMap<string, string>,
  ): void => {
    const missing: string[] = [];
    for (const cid of caseIds) {
      if (!visCache.has(cid)) missing.push(cid);
    }
    if (missing.length === 0) return;
    const batchMap = buildBlindVisibilityContextBatch(db, missing, caseStatesById);
    for (const [cid, ctx] of batchMap.entries()) {
      visCache.set(cid, ctx);
    }
  };
  const getVis = (caseId: string, caseState: string): BlindVisibilityContext => {
    const cached = visCache.get(caseId);
    if (cached) return cached;
    const ctx = buildBlindVisibilityContext(db, caseId, caseState);
    visCache.set(caseId, ctx);
    return ctx;
  };

  // --- 1. Run 侧 Keyset 分页（updated_at DESC, id ASC）---
  const runScopeConds: string[] = [];
  const runScopeParams: unknown[] = [];
  if (effectiveConversationId) {
    runScopeConds.push('c.conversation_id = ?');
    runScopeParams.push(effectiveConversationId);
  }
  if (effectiveProjectId) {
    runScopeConds.push('c.project_id = ?');
    runScopeParams.push(effectiveProjectId);
  }
  if (options.adapter) {
    runScopeConds.push('r.adapter = ?');
    runScopeParams.push(options.adapter);
  }
  if (options.threadId) {
    runScopeConds.push("json_extract(r.binding_json, '$.threadId') = ?");
    runScopeParams.push(options.threadId);
  }
  const runBaseConds = [...runScopeConds];
  const runBaseParams = [...runScopeParams];
  if (runStatus) {
    runBaseConds.push('r.status = ?');
    runBaseParams.push(runStatus);
  }

  const needsRunPostFilter = hasPathFilter || Boolean(options.threadId);
  const runBatchSize = needsRunPostFilter ? Math.max(PATH_FILTER_BATCH_MIN, limit + 1) : limit + 1;
  const matchedRunRows: Array<Record<string, unknown>> = [];
  let scanRunCursor: { updatedAt: string; id: string } | null = runCursor
    ? { updatedAt: runCursor.updatedAt, id: runCursor.id }
    : null;

  const postFilterCtx = {
    db,
    hasPathFilter,
    matchPathSet,
    threadId: options.threadId,
  };

  while (matchedRunRows.length < limit + 1) {
    const conds = [...runBaseConds];
    const params = [...runBaseParams];
    if (scanRunCursor) {
      conds.push('(r.updated_at < ? OR (r.updated_at = ? AND r.id > ?))');
      params.push(scanRunCursor.updatedAt, scanRunCursor.updatedAt, scanRunCursor.id);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const batch = db
      .prepare(
        `SELECT r.*,
                c.project_id AS _case_project_id,
                c.project_root AS _case_project_root,
                c.config_json AS _case_config_json,
                c.conversation_id AS _case_conversation_id,
                c.template AS _case_template,
                c.title AS _case_title,
                c.state AS _case_state,
                w.checkout_root AS _ws_checkout_root,
                w.lifecycle_json AS _ws_lifecycle_json
         FROM runs r
         JOIN cases c ON c.id = r.case_id
         LEFT JOIN workspaces w ON w.id = r.workspace_id
         ${where}
         ORDER BY r.updated_at DESC, r.id ASC
         LIMIT ?`,
      )
      .all(...params, runBatchSize) as Array<Record<string, unknown>>;

    if (batch.length === 0) break;

    for (const r of batch) {
      if (!matchesBoardRunPostFilter(r, postFilterCtx)) continue;
      matchedRunRows.push(r);
      if (matchedRunRows.length >= limit + 1) break;
    }

    if (batch.length < runBatchSize) break;
    const lastScanned = batch[batch.length - 1]!;
    scanRunCursor = {
      updatedAt: String(lastScanned['updated_at']),
      id: String(lastScanned['id']),
    };
  }

  const runsHasMore = matchedRunRows.length > limit;
  const pageRunRows = runsHasMore ? matchedRunRows.slice(0, limit) : matchedRunRows;

  // --- 2. Case 侧 Keyset 分页（updated_at DESC, id ASC）---
  const caseScopeConds: string[] = [];
  const caseScopeParams: unknown[] = [];
  if (effectiveConversationId) {
    caseScopeConds.push('c.conversation_id = ?');
    caseScopeParams.push(effectiveConversationId);
  }
  if (effectiveProjectId) {
    caseScopeConds.push('c.project_id = ?');
    caseScopeParams.push(effectiveProjectId);
  }
  const caseBaseConds = [...caseScopeConds];
  const caseBaseParams = [...caseScopeParams];
  if (caseState) {
    caseBaseConds.push('c.state = ?');
    caseBaseParams.push(caseState);
  }

  const caseBatchSize = hasPathFilter ? Math.max(PATH_FILTER_BATCH_MIN, limit + 1) : limit + 1;
  const matchedCaseRows: Array<Record<string, unknown>> = [];
  let scanCaseCursor: { updatedAt: string; id: string } | null = caseCursor
    ? { updatedAt: caseCursor.updatedAt, id: caseCursor.id }
    : null;

  while (matchedCaseRows.length < limit + 1) {
    const conds = [...caseBaseConds];
    const params = [...caseBaseParams];
    if (scanCaseCursor) {
      conds.push('(c.updated_at < ? OR (c.updated_at = ? AND c.id > ?))');
      params.push(scanCaseCursor.updatedAt, scanCaseCursor.updatedAt, scanCaseCursor.id);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const batch = db
      .prepare(
        `SELECT c.* FROM cases c
         ${where}
         ORDER BY c.updated_at DESC, c.id ASC
         LIMIT ?`,
      )
      .all(...params, caseBatchSize) as Array<Record<string, unknown>>;

    if (batch.length === 0) break;

    for (const c of batch) {
      if (!matchesBoardCasePathFilter(c, hasPathFilter, matchPathSet)) {
        continue;
      }
      matchedCaseRows.push(c);
      if (matchedCaseRows.length >= limit + 1) break;
    }

    if (batch.length < caseBatchSize) break;
    const lastScanned = batch[batch.length - 1]!;
    scanCaseCursor = {
      updatedAt: String(lastScanned['updated_at']),
      id: String(lastScanned['id']),
    };
  }

  const casesHasMore = matchedCaseRows.length > limit;
  const pageCaseRows = casesHasMore ? matchedCaseRows.slice(0, limit) : matchedCaseRows;

  // --- 3. 页级合并两侧 Case ID 与既有 caseState 批量加载盲审上下文（恒仅 2 条 SQL，零额外查 state）与关联工作区 ---
  const pageCaseIds = new Set<string>();
  const pageCaseStates = new Map<string, string>();
  const wsIds = new Set<string>();
  for (const r of pageRunRows) {
    const cid = String(r['case_id']);
    pageCaseIds.add(cid);
    if (typeof r['_case_state'] === 'string') pageCaseStates.set(cid, r['_case_state']);
    if (typeof r['workspace_id'] === 'string' && r['workspace_id'].length > 0) {
      wsIds.add(r['workspace_id']);
    }
  }
  for (const c of pageCaseRows) {
    const cid = String(c['id']);
    pageCaseIds.add(cid);
    if (typeof c['state'] === 'string') pageCaseStates.set(cid, c['state']);
  }
  ensureBatchVis(pageCaseIds, pageCaseStates);

  const wsMap = new Map<string, BoardWorkspaceProjection>();
  if (wsIds.size > 0) {
    const idList = [...wsIds];
    const placeholders = idList.map(() => '?').join(', ');
    const wsRows = db
      .prepare(`SELECT * FROM workspaces WHERE id IN (${placeholders})`)
      .all(...idList) as Array<Record<string, unknown>>;
    for (const w of wsRows) {
      const mapped = mapBoardWorkspaceRow(w);
      wsMap.set(mapped.id, mapped);
    }
  }

  const runs: BoardRunProjection[] = pageRunRows.map((r) => {
    const caseId = String(r['case_id']);
    const wsId = (r['workspace_id'] as string | null) ?? null;
    return projectBoardRun({
      db,
      row: r,
      projectId: String(r['_case_project_id']),
      projectRoot: String(r['_case_project_root']),
      conversationId: (r['_case_conversation_id'] as string | null) ?? null,
      caseTemplate: r['_case_template'] as CaseTemplate | undefined,
      caseTitle: (r['_case_title'] as string | null) ?? null,
      workspace: wsId ? (wsMap.get(wsId) ?? null) : null,
      vis: getVis(caseId, String(r['_case_state'])),
      viewer: 'external',
      readDiskSizes: false,
      verifyWorktreeRetention: false,
      runsDir: options.runsDir,
    });
  });

  const cases: BoardCompactCaseProjection[] = projectCompactCasesBatch(db, pageCaseRows, getVis);
  const activeWorkers: readonly BoardActiveWorkerSummary[] =
    options.includeActiveWorkers === false
      ? Object.freeze([])
      : queryBoardActiveWorkersRead(db, {
          conversationId: effectiveConversationId,
          projectId: effectiveProjectId,
          workspaceMatchPaths: hasPathFilter ? workspaceMatchPaths : undefined,
          adapter: options.adapter,
        });

  // --- 4. 全局范围计数（独立于 status）与同筛选口径分页总数 ---
  const counts = computeBoardCounts({
    ...postFilterCtx,
    runScopeConds,
    runScopeParams,
    runBaseConds,
    runBaseParams,
    caseScopeConds,
    caseScopeParams,
    caseBaseConds,
    caseBaseParams,
  });

  const lastRun = runs[runs.length - 1];
  const lastCase = cases[cases.length - 1];

  return {
    asOf,
    runs,
    cases,
    activeWorkers,
    nextCursor: runsHasMore && lastRun ? encodeBoardCursor(lastRun.updatedAt, lastRun.runId, runFilterHash) : null,
    casesNextCursor:
      casesHasMore && lastCase
        ? encodeBoardCursor(lastCase.updatedAt, lastCase.caseId, caseFilterHash)
        : null,
    activeRunCount: counts.activeRunCount,
    activeCaseCount: counts.activeCaseCount,
    waitingCaseCount: counts.waitingCaseCount,
    unresolvedUnknownCount: counts.unresolvedUnknownCount,
    totalRunCount: counts.totalRunCount,
    totalCaseCount: counts.totalCaseCount,
    blockedBy: [],
  };
}

/** 看板 Run 详情查询（{ runId }）：扁平 Run 投影 + projectId/projectRoot/caseState/workspace + 真实文件大小与 worktree 复核。 */
export function queryBoardRunDetailRead(
  db: SqliteDatabaseLike,
  runId: string,
  options: {
    readonly runsDir?: string;
    readonly viewer?: VisibilityViewer;
    readonly retentionVerifier?: WorktreeRetentionVerifier;
  } = {},
): BoardRunDetailResult | null {
  const row = db
    .prepare(
      `SELECT r.*,
              c.project_id AS _case_project_id,
              c.project_root AS _case_project_root,
              c.conversation_id AS _case_conversation_id,
              c.template AS _case_template,
              c.title AS _case_title,
              c.state AS _case_state
       FROM runs r
       JOIN cases c ON c.id = r.case_id
       WHERE r.id = ?`,
    )
    .get(runId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const wsId = (row['workspace_id'] as string | null) ?? null;
  let workspace: BoardWorkspaceProjection | null = null;
  if (wsId) {
    const wsRow = db.prepare(`SELECT * FROM workspaces WHERE id = ?`).get(wsId) as
      | Record<string, unknown>
      | undefined;
    workspace = wsRow ? mapBoardWorkspaceRow(wsRow) : null;
  }

  const caseId = String(row['case_id']);
  const caseState = row['_case_state'] as CaseState;
  const vis = buildBlindVisibilityContext(db, caseId, caseState);
  const projectRoot = String(row['_case_project_root']);
  const projected = projectBoardRun({
    db,
    row,
    projectId: String(row['_case_project_id']),
    projectRoot,
    conversationId: (row['_case_conversation_id'] as string | null) ?? null,
    caseTemplate: row['_case_template'] as CaseTemplate | undefined,
    caseTitle: (row['_case_title'] as string | null) ?? null,
    workspace,
    vis,
    viewer: options.viewer ?? 'external',
    readDiskSizes: true,
    verifyWorktreeRetention: true,
    retentionVerifier: options.retentionVerifier,
    runsDir: options.runsDir,
  });

  return {
    ...projected,
    projectRoot,
    caseState,
    workspace,
  };
}

/** 看板 Case 详情查询（{ caseId, afterPostId?, limit? }）：成员剥离敏感键、runs 经临时线程清洗、posts 升序分页。 */
export function queryBoardCaseDetailRead(
  db: SqliteDatabaseLike,
  caseId: string,
  options: {
    readonly afterPostId?: number;
    readonly limit?: number;
    readonly viewer?: VisibilityViewer;
  } = {},
): BoardCaseDetailResult | null {
  const row = db.prepare(`SELECT * FROM cases WHERE id = ?`).get(caseId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;

  const viewer: VisibilityViewer = options.viewer ?? 'external';
  const afterPostId = options.afterPostId ?? 0;
  if (!Number.isInteger(afterPostId) || afterPostId < 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'afterPostId 必须为非负整数。');
  }
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'board_detail case limit 必须为 1–500 整数。');
  }

  const vis = buildBlindVisibilityContext(db, caseId, row['state'] as CaseState);
  const runRows = db
    .prepare(`SELECT * FROM runs WHERE case_id = ? ORDER BY segment ASC, created_at ASC, id ASC`)
    .all(caseId) as Array<Record<string, unknown>>;
  const triggerRunMap = buildTriggerRunMapFromRows(runRows);
  const compact = projectCompactCase(db, row, vis, { triggerRunMap });
  const postRows = db
    .prepare(`SELECT * FROM posts WHERE case_id = ? AND id > ? ORDER BY id ASC LIMIT ?`)
    .all(caseId, afterPostId, limit) as Array<Record<string, unknown>>;
  const wsRows = db
    .prepare(
      `SELECT DISTINCT w.* FROM workspaces w
       LEFT JOIN runs r ON r.workspace_id = w.id
       WHERE w.owner_case_id = ? OR r.case_id = ?
       ORDER BY w.id ASC`,
    )
    .all(caseId, caseId) as Array<Record<string, unknown>>;

  const posts: PostView[] = postRows.map((p) => {
    const kind = p['kind'] as PostKind;
    const rawPayload = parseJsonObject(p['payload_json'] as string);
    const basePayload =
      viewer !== 'internal_gather' && kind === 'control'
        ? sanitizeControlPayloadForExternal(rawPayload)
        : kind === 'delivery'
          ? normalizeDeliveryPayloadOnRead(rawPayload)
          : rawPayload;
    return {
      id: Number(p['id']),
      caseId: String(p['case_id']),
      segment: Number(p['segment']),
      kind,
      fromMember: (p['from_member'] as string | null) ?? null,
      toMembers:
        typeof p['to_members_json'] === 'string'
          ? parseJsonArray<string>(p['to_members_json'])
          : null,
      refPostId: p['ref_post_id'] !== null ? Number(p['ref_post_id']) : null,
      sourceRunId: (p['source_run_id'] as string | null) ?? null,
      requestId: (p['request_id'] as string | null) ?? null,
      payload: basePayload,
      receipt:
        typeof p['receipt_json'] === 'string' ? parseJsonObject(p['receipt_json']) : null,
      createdAt: String(p['created_at']),
    };
  });

  const rawMembers = parseJsonArray<Record<string, unknown>>(row['members_json'] as string);
  const members =
    viewer === 'internal_gather'
      ? rawMembers
      : rawMembers.map((m) => sanitizeMemberForExternal(m));

  const runs = runRows.map((r) => projectEmbeddedCaseRun(db, r, vis, viewer));

  const normalizedConfig = normalizeCaseConfigOnRead(
    parseJsonObject(row['config_json'] as string),
    caseId,
    String(row['updated_at']),
  );

  return {
    id: caseId,
    ...compact,
    brief: String(row['brief']),
    actorSubject: (row['actor_subject'] as string | null) ?? null,
    config:
      viewer === 'internal_gather'
        ? normalizedConfig
        : sanitizeCaseConfigForExternal(normalizedConfig),
    members,
    returnHolds: parseReturnHolds(row['return_holds_json'] as string),
    currentV: Number(row['current_v']),
    currentQ: Number(row['current_q']),
    posts,
    runs,
    workspaces: wsRows.map(mapBoardWorkspaceRow),
  };
}

/** 列出看板全部工作区投影（含 createdAt / updatedAt）。 */
export function listBoardWorkspacesRead(db: SqliteDatabaseLike): readonly BoardWorkspaceProjection[] {
  const rows = db
    .prepare(`SELECT * FROM workspaces ORDER BY updated_at DESC, id ASC`)
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapBoardWorkspaceRow);
}
