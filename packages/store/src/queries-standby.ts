// packages/store/src/queries-standby.ts — 有界轻量 standbySeats 只读待命席发现投影（零 N+1 批量 SQL，严格核验真实 converged/standby_ready 出口）

import {
  isVerifiedStandbyReadyExit,
  parseProtocolExitFact,
} from '@ovsr/protocol';
import { collectCaseCandidatePaths } from './board-cursor.ts';
import {
  parseJsonArray,
  parseJsonObject,
  type SqliteDatabaseLike,
} from './db-types.ts';

/** projects(includeActivity: true) 返回的待命查询席数量硬上限。 */
export const MAX_STANDBY_SEATS = 8 as const;

export interface StandbySeatSummary {
  readonly caseId: string;
  readonly revision: number;
  readonly segment: number;
  readonly projectId: string;
  readonly checkoutRoot: string;
  readonly conversationId: string | null;
  readonly title: string;
  readonly adapter: string;
  readonly workerId: string | null;
  readonly remainingRuns: number;
  readonly updatedAt: string;
}

interface CandidateStandbyCaseRow {
  readonly id: string;
  readonly project_id: string;
  readonly project_root: string;
  readonly title: string;
  readonly conversation_id: string | null;
  readonly config_json: string;
  readonly members_json: string;
  readonly revision: number;
  readonly segment: number;
  readonly remaining_runs: number;
  readonly updated_at: string;
  readonly active_run_count: number;
  readonly unresolved_unknown_count: number;
}

interface SegmentExitControlRow {
  readonly id: number;
  readonly case_id: string;
  readonly payload_json: string;
  readonly receipt_json: string;
}

interface LatestSeatRunRow {
  readonly case_id: string;
  readonly adapter: string;
  readonly execution_json: string;
  readonly checkout_root: string | null;
}

function asNonEmptyStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 批量查询并严格核验轻量有界 standbySeats（常数次 SQL，严禁逐席 N+1）：
 * 1. 仅限 template='single'、state='waiting'、config.retention='standby'、零活跃 Run、零未释放 unknown 占位；
 * 2. 严格批量读取本段最新携带 exit 的 control 帖，核验 exit.class === 'converged' && exit.reason === 'standby_ready'（防 pause(reason:'standby_ready') 冒充）；
 * 3. 遵循 projectPath / projectId 筛选，按 updated_at DESC, id DESC 裁剪至最多 8 席。
 */
export function queryStandbySeatsRead(
  db: SqliteDatabaseLike,
  options?: {
    readonly matchSet?: ReadonlySet<string> | null;
    readonly hasEmptyProjectIdMatch?: boolean;
    readonly limit?: number;
  },
): readonly StandbySeatSummary[] {
  if (options?.hasEmptyProjectIdMatch) {
    return [];
  }
  const maxSeats = Math.max(1, Math.min(MAX_STANDBY_SEATS, options?.limit ?? MAX_STANDBY_SEATS));

  const candidateRows = db
    .prepare(
      `SELECT c.id, c.project_id, c.project_root, c.title, c.conversation_id,
              c.config_json, c.members_json, c.revision, c.segment,
              c.remaining_runs, c.updated_at,
              (SELECT COUNT(*) FROM runs r
               WHERE r.case_id = c.id AND r.status IN ('starting', 'running', 'stopping')) AS active_run_count,
              (SELECT COUNT(*) FROM runs r
               WHERE r.case_id = c.id AND r.status = 'unknown' AND r.released_at IS NULL) AS unresolved_unknown_count
       FROM cases c
       WHERE c.state = 'waiting'
         AND c.template = 'single'
         AND c.reason = 'standby_ready'
         AND json_extract(c.config_json, '$.retention') = 'standby'
       ORDER BY c.updated_at DESC, c.id DESC`,
    )
    .all() as CandidateStandbyCaseRow[];

  if (candidateRows.length === 0) {
    return [];
  }

  const matchSet = options?.matchSet ?? null;
  const filteredCandidates: CandidateStandbyCaseRow[] = [];
  for (const row of candidateRows) {
    if (Number(row.active_run_count) > 0 || Number(row.unresolved_unknown_count) > 0) {
      continue;
    }
    const cfg = parseJsonObject(row.config_json);
    if (cfg['retention'] !== 'standby') {
      continue;
    }
    if (
      matchSet &&
      !collectCaseCandidatePaths(row.project_root, row.config_json).some((p) => matchSet.has(p))
    ) {
      continue;
    }
    filteredCandidates.push(row);
  }

  if (filteredCandidates.length === 0) {
    return [];
  }

  // 批量查询所有候选 Case 当前段的退出控制帖（单次 SQL，严禁逐席 N+1）
  const candIds = filteredCandidates.map((c) => c.id);
  const candPlaceholders = candIds.map(() => '?').join(', ');
  const exitRows = db
    .prepare(
      `SELECT p.id, p.case_id, p.payload_json, p.receipt_json
       FROM posts p
       JOIN cases c ON c.id = p.case_id AND p.segment = c.segment
       WHERE p.case_id IN (${candPlaceholders})
         AND p.kind = 'control'
         AND (
           json_extract(p.payload_json, '$.exit') IS NOT NULL
           OR json_extract(p.receipt_json, '$.exit') IS NOT NULL
         )
       ORDER BY p.case_id ASC, p.id DESC`,
    )
    .all(...candIds) as SegmentExitControlRow[];

  const verifiedCaseIds = new Set<string>();
  const seenExitCaseIds = new Set<string>();
  for (const row of exitRows) {
    if (seenExitCaseIds.has(row.case_id)) continue;
    seenExitCaseIds.add(row.case_id);
    const payload = parseJsonObject(row.payload_json);
    const receipt = parseJsonObject(row.receipt_json);
    const parsedExit = parseProtocolExitFact(payload['exit'] ?? receipt['exit']);
    if (isVerifiedStandbyReadyExit(parsedExit)) {
      verifiedCaseIds.add(row.case_id);
    }
  }

  const verifiedCases = filteredCandidates
    .filter((c) => verifiedCaseIds.has(c.id))
    .slice(0, maxSeats);
  if (verifiedCases.length === 0) {
    return [];
  }

  // 批量查询已核验席位（<= 8）的最新 Run 与关联工作区物理检出根（单次 SQL，零 N+1）
  const verifiedIds = verifiedCases.map((c) => c.id);
  const verifiedPlaceholders = verifiedIds.map(() => '?').join(', ');
  const runRows = db
    .prepare(
      `SELECT r.case_id, r.adapter, r.execution_json, w.checkout_root
       FROM runs r
       LEFT JOIN workspaces w ON w.id = r.workspace_id
       WHERE r.case_id IN (${verifiedPlaceholders})
       ORDER BY r.created_at DESC, r.id DESC`,
    )
    .all(...verifiedIds) as LatestSeatRunRow[];

  const latestRunByCaseId = new Map<string, LatestSeatRunRow>();
  for (const r of runRows) {
    if (!latestRunByCaseId.has(r.case_id)) {
      latestRunByCaseId.set(r.case_id, r);
    }
  }

  return verifiedCases.map((c): StandbySeatSummary => {
    const members = parseJsonArray<Record<string, unknown>>(c.members_json);
    const firstMember = members[0] ?? {};
    const latestRun = latestRunByCaseId.get(c.id);
    const latestExec = latestRun ? parseJsonObject(latestRun.execution_json) : {};
    const adapter =
      asNonEmptyStr(latestRun?.adapter) ?? asNonEmptyStr(firstMember['adapter']) ?? 'agy-acp';
    const workerId =
      asNonEmptyStr(latestExec['workerId']) ?? asNonEmptyStr(firstMember['workerId']);
    const checkoutRoot = asNonEmptyStr(latestRun?.checkout_root) ?? c.project_root;

    return {
      caseId: c.id,
      revision: Number(c.revision),
      segment: Number(c.segment),
      projectId: c.project_id,
      checkoutRoot,
      conversationId: c.conversation_id ?? null,
      title: c.title,
      adapter,
      workerId,
      remainingRuns: Number(c.remaining_runs),
      updatedAt: c.updated_at,
    };
  });
}
