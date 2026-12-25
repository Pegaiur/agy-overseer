// packages/store/src/board-counts.ts — 看板全局范围计数与同筛选口径分页总数（共享路径/盲审/临时轮过滤谓词）

import { collectCaseCandidatePaths, rowMatchesWorkspacePaths } from './board-cursor.ts';
import type { SqliteDatabaseLike } from './db-types.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import type { BlindVisibilityContext } from './visibility.ts';

const COUNT_SCAN_BATCH_SIZE = 200 as const;

export interface BoardPostFilterContext {
  readonly db: SqliteDatabaseLike;
  readonly hasPathFilter: boolean;
  readonly matchPathSet: ReadonlySet<string>;
  readonly threadId?: string;
  readonly getVis: (caseId: string) => BlindVisibilityContext;
}

/** Run 侧后置过滤统一谓词（分页扫描、全局范围计数与同筛选总数三处复用，防止盲审/临时轮侧信道泄漏）。 */
export function matchesBoardRunPostFilter(
  row: Record<string, unknown>,
  ctx: BoardPostFilterContext,
): boolean {
  if (ctx.hasPathFilter) {
    const okPath = rowMatchesWorkspacePaths(
      String(row['_case_project_root']),
      (row['_case_config_json'] as string | null) ?? null,
      (row['_ws_checkout_root'] as string | null) ?? null,
      (row['_ws_lifecycle_json'] as string | null) ?? null,
      ctx.matchPathSet,
    );
    if (!okPath) return false;
  }
  if (ctx.threadId) {
    const vis = ctx.getVis(String(row['case_id']));
    if (vis.hiddenRunIds.has(String(row['id']))) return false;
    const { isEphemeral } = resolveRunBindingAndEphemeralOnRead(ctx.db, {
      case_id: String(row['case_id']),
      adapter: String(row['adapter']),
      input_json: row['input_json'] as string,
      binding_json: row['binding_json'] as string,
    });
    if (isEphemeral) return false;
  }
  return true;
}

/** Case 侧路径后置过滤统一谓词（分页扫描、全局范围计数与同筛选总数三处复用）。 */
export function matchesBoardCasePathFilter(
  row: Record<string, unknown>,
  hasPathFilter: boolean,
  matchPathSet: ReadonlySet<string>,
): boolean {
  if (!hasPathFilter) return true;
  const cPaths = collectCaseCandidatePaths(
    String(row['project_root']),
    (row['config_json'] as string | null) ?? null,
  );
  return cPaths.some((f) => matchPathSet.has(f));
}

export interface ComputeBoardCountsOptions extends BoardPostFilterContext {
  readonly runScopeConds: readonly string[];
  readonly runScopeParams: readonly unknown[];
  readonly runBaseConds: readonly string[];
  readonly runBaseParams: readonly unknown[];
  readonly caseScopeConds: readonly string[];
  readonly caseScopeParams: readonly unknown[];
  readonly caseBaseConds: readonly string[];
  readonly caseBaseParams: readonly unknown[];
  readonly ensureBatchVis: (caseIds: Iterable<string>) => void;
}

export interface BoardComputedCounts {
  readonly activeRunCount: number;
  readonly activeCaseCount: number;
  readonly waitingCaseCount: number;
  readonly unresolvedUnknownCount: number;
  readonly totalRunCount: number;
  readonly totalCaseCount: number;
}

/**
 * 同步计算两套看板计数：
 * 1. 全局范围计数（activeRunCount / activeCaseCount / waitingCaseCount / unresolvedUnknownCount）：
 *    遵循 scope / project / adapter / threadId，严格独立于 status 筛选；
 * 2. 同筛选口径分页总数（totalRunCount / totalCaseCount）：
 *    与 Run/Case 分页完全同口径（含 status、路径过滤及 threadId 盲审隐藏/临时轮排除）。
 */
export function computeBoardCounts(opts: ComputeBoardCountsOptions): BoardComputedCounts {
  const {
    db,
    hasPathFilter,
    matchPathSet,
    threadId,
    runScopeConds,
    runScopeParams,
    runBaseConds,
    runBaseParams,
    caseScopeConds,
    caseScopeParams,
    caseBaseConds,
    caseBaseParams,
    ensureBatchVis,
  } = opts;
  const needsRunPostFilter = hasPathFilter || Boolean(threadId);

  // --- A. Run 侧全局范围计数（独立于 status） ---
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
    if (threadId && candidateRunRows.length > 0) {
      ensureBatchVis(candidateRunRows.map((r) => String(r['case_id'])));
    }
    for (const r of candidateRunRows) {
      if (!matchesBoardRunPostFilter(r, opts)) continue;
      const st = String(r['status']);
      if (st === 'starting' || st === 'running' || st === 'stopping') {
        activeRunCount += 1;
      } else if (st === 'unknown' && (r['released_at'] === null || r['released_at'] === undefined)) {
        unresolvedUnknownCount += 1;
      }
    }
  }

  // --- B. Case 侧全局范围计数（独立于 status） ---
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
      if (!matchesBoardCasePathFilter(c, hasPathFilter, matchPathSet)) continue;
      const st = String(c['state']);
      if (st === 'running') activeCaseCount += 1;
      else if (st === 'waiting') waitingCaseCount += 1;
    }
  }

  // --- C. 同筛选口径 Run 总数（与 Run 分页完全一致；后置过滤走有界 Keyset 分批扫描防全表无界拉取） ---
  let totalRunCount = 0;
  const runBaseWhere = runBaseConds.length > 0 ? `WHERE ${runBaseConds.join(' AND ')}` : '';
  if (!needsRunPostFilter) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM runs r
         JOIN cases c ON c.id = r.case_id
         ${runBaseWhere}`,
      )
      .get(...runBaseParams) as { cnt?: number } | undefined;
    totalRunCount = Number(row?.cnt ?? 0);
  } else {
    let scanCursor: { updatedAt: string; id: string } | null = null;
    while (true) {
      const conds = [...runBaseConds];
      const params = [...runBaseParams];
      if (scanCursor) {
        conds.push('(r.updated_at < ? OR (r.updated_at = ? AND r.id > ?))');
        params.push(scanCursor.updatedAt, scanCursor.updatedAt, scanCursor.id);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
      const batch = db
        .prepare(
          `SELECT r.id, r.updated_at, r.case_id, r.adapter, r.input_json, r.binding_json,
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
        .all(...params, COUNT_SCAN_BATCH_SIZE) as Array<Record<string, unknown>>;
      if (batch.length === 0) break;
      if (threadId) {
        ensureBatchVis(batch.map((r) => String(r['case_id'])));
      }
      for (const r of batch) {
        if (!matchesBoardRunPostFilter(r, opts)) continue;
        totalRunCount += 1;
      }
      if (batch.length < COUNT_SCAN_BATCH_SIZE) break;
      const last = batch[batch.length - 1]!;
      scanCursor = { updatedAt: String(last['updated_at']), id: String(last['id']) };
    }
  }

  // --- D. 同筛选口径 Case 总数（与 Case 分页完全一致；路径过滤走有界 Keyset 分批扫描防无界全表预扫） ---
  let totalCaseCount = 0;
  const caseBaseWhere = caseBaseConds.length > 0 ? `WHERE ${caseBaseConds.join(' AND ')}` : '';
  if (!hasPathFilter) {
    const row = db
      .prepare(`SELECT COUNT(*) AS cnt FROM cases c ${caseBaseWhere}`)
      .get(...caseBaseParams) as { cnt?: number } | undefined;
    totalCaseCount = Number(row?.cnt ?? 0);
  } else {
    let scanCursor: { updatedAt: string; id: string } | null = null;
    while (true) {
      const conds = [...caseBaseConds];
      const params = [...caseBaseParams];
      if (scanCursor) {
        conds.push('(c.updated_at < ? OR (c.updated_at = ? AND c.id > ?))');
        params.push(scanCursor.updatedAt, scanCursor.updatedAt, scanCursor.id);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
      const batch = db
        .prepare(
          `SELECT c.id, c.updated_at, c.project_root, c.config_json
           FROM cases c
           ${where}
           ORDER BY c.updated_at DESC, c.id ASC
           LIMIT ?`,
        )
        .all(...params, COUNT_SCAN_BATCH_SIZE) as Array<Record<string, unknown>>;
      if (batch.length === 0) break;
      for (const c of batch) {
        if (!matchesBoardCasePathFilter(c, hasPathFilter, matchPathSet)) continue;
        totalCaseCount += 1;
      }
      if (batch.length < COUNT_SCAN_BATCH_SIZE) break;
      const last = batch[batch.length - 1]!;
      scanCursor = { updatedAt: String(last['updated_at']), id: String(last['id']) };
    }
  }

  return {
    activeRunCount,
    activeCaseCount,
    waitingCaseCount,
    unresolvedUnknownCount,
    totalRunCount,
    totalCaseCount,
  };
}
