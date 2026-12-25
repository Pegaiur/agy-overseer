// packages/store/src/board-queries.ts — Store 看板双游标 Keyset 分页（listBoard）与看板详情查询

import {
  CASE_STATES,
  ContractError,
  ERROR_CODES,
  RUN_STATUSES,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
  type BoardWorkspaceProjection,
  type CaseState,
  type PostKind,
  type RunStatus,
} from '@ovsr/protocol';
import {
  BOARD_MAX_CURSOR_LENGTH,
  collectCaseCandidatePaths,
  computeBoardFilterHash,
  decodeAndVerifyBoardCursor,
  encodeBoardCursor,
  resolveBoardWorkspaceMatchPaths,
  rowMatchesWorkspacePaths,
  type BoardCursorPayload,
} from './board-cursor.ts';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';

export {
  BOARD_MAX_CURSOR_LENGTH,
  computeBoardFilterHash,
  decodeAndFoldBoardPath,
  decodeAndVerifyBoardCursor,
  encodeBoardCursor,
  resolveBoardWorkspaceMatchPaths,
  type BoardCursorPayload,
} from './board-cursor.ts';
import {
  mapBoardWorkspaceRow,
  projectBoardRun,
  projectCompactCase,
  projectEmbeddedCaseRun,
  type WorktreeRetentionVerifier,
} from './board-projection.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import type { PostView } from './queries-types.ts';
import { parseReturnHolds } from './return-holds.ts';
import {
  buildBlindVisibilityContext,
  buildBlindVisibilityContextBatch,
  filterPostForViewer,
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
const VALID_ADAPTERS: ReadonlySet<string> = new Set(['agy-acp', 'codex-gpt', 'hermes-acp']);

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
}

export interface ListBoardResult {
  readonly asOf: string;
  readonly runs: readonly BoardRunProjection[];
  readonly cases: readonly BoardCompactCaseProjection[];
  readonly nextCursor: string | null;
  readonly casesNextCursor: string | null;
  readonly activeRunCount: number;
  readonly activeCaseCount: number;
  readonly waitingCaseCount: number;
  readonly unresolvedUnknownCount: number;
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

  const workspaceMatchPaths = resolveBoardWorkspaceMatchPaths(db, {
    projectId: options.projectId,
    projectPath: options.projectPath,
    explicitMatchPaths: options.workspaceMatchPaths,
  });
  const hasPathFilter = workspaceMatchPaths.length > 0;
  const matchPathSet = new Set(workspaceMatchPaths);
  const effectiveProjectId = !hasPathFilter && options.projectId ? options.projectId : null;

  const runFilterHash = computeBoardFilterHash({
    board: true,
    scope,
    conversationId: effectiveConversationId,
    projectId: options.projectId ?? null,
    workspaceMatchPaths,
    adapter: options.adapter ?? null,
    threadId: options.threadId ?? null,
    status: runStatus,
  });
  const caseFilterHash = computeBoardFilterHash({
    boardCases: true,
    scope,
    conversationId: effectiveConversationId,
    projectId: options.projectId ?? null,
    workspaceMatchPaths,
    state: caseState,
  });

  const runCursor = decodeAndVerifyBoardCursor(options.cursor, runFilterHash, 'cursor');
  const caseCursor = decodeAndVerifyBoardCursor(options.casesCursor, caseFilterHash, 'casesCursor');
  const asOf = options.now ?? new Date().toISOString();

  const visCache = new Map<string, BlindVisibilityContext>();
  const ensureBatchVis = (caseIds: Iterable<string>): void => {
    const missing: string[] = [];
    for (const cid of caseIds) {
      if (!visCache.has(cid)) missing.push(cid);
    }
    if (missing.length === 0) return;
    const batchMap = buildBlindVisibilityContextBatch(db, missing);
    for (const [cid, ctx] of batchMap.entries()) {
      visCache.set(cid, ctx);
    }
  };
  const getVis = (caseId: string): BlindVisibilityContext => {
    const cached = visCache.get(caseId);
    if (cached) return cached;
    const ctx = buildBlindVisibilityContext(db, caseId);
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

    if (options.threadId) {
      ensureBatchVis(batch.map((r) => String(r['case_id'])));
    }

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
      if (options.threadId) {
        const ctx = getVis(String(r['case_id']));
        if (ctx.hiddenRunIds.has(String(r['id']))) continue;
        const { isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
          case_id: String(r['case_id']),
          adapter: String(r['adapter']),
          input_json: r['input_json'] as string,
          binding_json: r['binding_json'] as string,
        });
        if (isEphemeral) continue;
      }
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
      if (hasPathFilter) {
        const cPaths = collectCaseCandidatePaths(
          String(c['project_root']),
          (c['config_json'] as string | null) ?? null,
        );
        if (!cPaths.some((f) => matchPathSet.has(f))) {
          continue;
        }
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

  // --- 3. 页级合并两侧 Case ID 批量加载盲审可见性（恒仅 2 条 SQL）与关联工作区 ---
  const pageCaseIds = new Set<string>();
  const wsIds = new Set<string>();
  for (const r of pageRunRows) {
    pageCaseIds.add(String(r['case_id']));
    if (typeof r['workspace_id'] === 'string' && r['workspace_id'].length > 0) {
      wsIds.add(r['workspace_id']);
    }
  }
  for (const c of pageCaseRows) {
    pageCaseIds.add(String(c['id']));
  }
  ensureBatchVis(pageCaseIds);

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
      workspace: wsId ? (wsMap.get(wsId) ?? null) : null,
      vis: getVis(caseId),
      viewer: 'external',
      readDiskSizes: false,
      verifyWorktreeRetention: false,
      runsDir: options.runsDir,
    });
  });

  const cases: BoardCompactCaseProjection[] = pageCaseRows.map((c) =>
    projectCompactCase(db, c, getVis(String(c['id']))),
  );

  // --- 4. 独立于分页与 status 状态筛选的全局范围计数（遵循 scope/project/adapter/threadId）---
  let activeRunCount = 0;
  let unresolvedUnknownCount = 0;
  const runCountConds = [
    ...runScopeConds,
    "(r.status IN ('starting', 'running', 'stopping') OR (r.status = 'unknown' AND r.released_at IS NULL))",
  ];
  const runCountWhere = `WHERE ${runCountConds.join(' AND ')}`;
  if (!needsRunPostFilter) {
    const runCountRow = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN r.status IN ('starting', 'running', 'stopping') THEN 1 ELSE 0 END), 0) AS active_runs,
           COALESCE(SUM(CASE WHEN r.status = 'unknown' AND r.released_at IS NULL THEN 1 ELSE 0 END), 0) AS unresolved_unknowns
         FROM runs r
         JOIN cases c ON c.id = r.case_id
         ${runCountWhere}`,
      )
      .get(...runScopeParams) as { active_runs?: number; unresolved_unknowns?: number } | undefined;
    activeRunCount = Number(runCountRow?.active_runs ?? 0);
    unresolvedUnknownCount = Number(runCountRow?.unresolved_unknowns ?? 0);
  } else {
    const candidateRunRows = db
      .prepare(
        `SELECT r.id, r.case_id, r.adapter, r.status, r.released_at, r.input_json, r.binding_json,
                c.project_root AS _case_project_root,
                c.config_json AS _case_config_json,
                w.checkout_root AS _ws_checkout_root,
                w.lifecycle_json AS _ws_lifecycle_json
         FROM runs r
         JOIN cases c ON c.id = r.case_id
         LEFT JOIN workspaces w ON w.id = r.workspace_id
         ${runCountWhere}`,
      )
      .all(...runScopeParams) as Array<Record<string, unknown>>;
    if (options.threadId && candidateRunRows.length > 0) {
      ensureBatchVis(candidateRunRows.map((r) => String(r['case_id'])));
    }
    for (const r of candidateRunRows) {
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
      if (options.threadId) {
        const ctx = getVis(String(r['case_id']));
        if (ctx.hiddenRunIds.has(String(r['id']))) continue;
        const { isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
          case_id: String(r['case_id']),
          adapter: String(r['adapter']),
          input_json: r['input_json'] as string,
          binding_json: r['binding_json'] as string,
        });
        if (isEphemeral) continue;
      }
      const st = String(r['status']);
      if (st === 'starting' || st === 'running' || st === 'stopping') {
        activeRunCount += 1;
      } else if (st === 'unknown' && (r['released_at'] === null || r['released_at'] === undefined)) {
        unresolvedUnknownCount += 1;
      }
    }
  }

  let activeCaseCount = 0;
  let waitingCaseCount = 0;
  const caseCountConds = [...caseScopeConds, "c.state IN ('running', 'waiting')"];
  const caseCountWhere = `WHERE ${caseCountConds.join(' AND ')}`;
  if (!hasPathFilter) {
    const caseCountRow = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN c.state = 'running' THEN 1 ELSE 0 END), 0) AS active_cases,
           COALESCE(SUM(CASE WHEN c.state = 'waiting' THEN 1 ELSE 0 END), 0) AS waiting_cases
         FROM cases c
         ${caseCountWhere}`,
      )
      .get(...caseScopeParams) as { active_cases?: number; waiting_cases?: number } | undefined;
    activeCaseCount = Number(caseCountRow?.active_cases ?? 0);
    waitingCaseCount = Number(caseCountRow?.waiting_cases ?? 0);
  } else {
    const candidateCaseRows = db
      .prepare(
        `SELECT c.state, c.project_root, c.config_json
         FROM cases c
         ${caseCountWhere}`,
      )
      .all(...caseScopeParams) as Array<Record<string, unknown>>;
    for (const c of candidateCaseRows) {
      const cPaths = collectCaseCandidatePaths(
        String(c['project_root']),
        (c['config_json'] as string | null) ?? null,
      );
      if (!cPaths.some((f) => matchPathSet.has(f))) continue;
      const st = String(c['state']);
      if (st === 'running') activeCaseCount += 1;
      else if (st === 'waiting') waitingCaseCount += 1;
    }
  }

  const lastRun = runs[runs.length - 1];
  const lastCase = cases[cases.length - 1];

  return {
    asOf,
    runs,
    cases,
    nextCursor: runsHasMore && lastRun ? encodeBoardCursor(lastRun.updatedAt, lastRun.runId, runFilterHash) : null,
    casesNextCursor:
      casesHasMore && lastCase
        ? encodeBoardCursor(lastCase.updatedAt, lastCase.caseId, caseFilterHash)
        : null,
    activeRunCount,
    activeCaseCount,
    waitingCaseCount,
    unresolvedUnknownCount,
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
  const vis = buildBlindVisibilityContext(db, caseId);
  const projectRoot = String(row['_case_project_root']);
  const projected = projectBoardRun({
    db,
    row,
    projectId: String(row['_case_project_id']),
    projectRoot,
    conversationId: (row['_case_conversation_id'] as string | null) ?? null,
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
    caseState: row['_case_state'] as CaseState,
    workspace,
  };
}

/** 看板 Case 详情查询（{ caseId, afterPostId?, limit? }）：成员剥离敏感键、runs 经双重遮罩清洗、posts 升序分页。 */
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

  const vis = buildBlindVisibilityContext(db, caseId);
  const compact = projectCompactCase(db, row, vis);

  const runRows = db
    .prepare(`SELECT * FROM runs WHERE case_id = ? ORDER BY segment ASC, created_at ASC, id ASC`)
    .all(caseId) as Array<Record<string, unknown>>;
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
        : rawPayload;
    return filterPostForViewer(
      {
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
      },
      vis,
      viewer,
    );
  });

  const rawMembers = parseJsonArray<Record<string, unknown>>(row['members_json'] as string);
  const members =
    viewer === 'internal_gather'
      ? rawMembers
      : rawMembers.map((m) => sanitizeMemberForExternal(m));

  const runs = runRows.map((r) => projectEmbeddedCaseRun(db, r, vis, viewer));

  return {
    id: caseId,
    ...compact,
    brief: String(row['brief']),
    actorSubject: (row['actor_subject'] as string | null) ?? null,
    config: parseJsonObject(row['config_json'] as string),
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
