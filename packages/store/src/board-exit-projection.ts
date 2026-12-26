// packages/store/src/board-exit-projection.ts — 看板 Case 紧凑投影、异常出口批量触发 Run 归因与建议动作归一化

import type {
  BoardCaseExitProjection,
  BoardCompactCaseProjection,
  CaseState,
  CaseTemplate,
} from '@ovsr/protocol';
import { normalizeBoardSuggestedActions } from '@ovsr/protocol/ui';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveCaseExitEnvelope, type CaseExitProjection } from './queries.ts';
import {
  buildBlindVisibilityContext,
  type BlindVisibilityContext,
} from './visibility.ts';

/** 仅对 3 类异常 Run 出口回填触发 Run 归因，且要求 Run 终态与出口原因严格同态。 */
const FAULT_EXIT_EXPECTED_RUN_STATUS: ReadonlyMap<string, string> = new Map([
  ['run_blocked', 'blocked'],
  ['run_failed', 'failed'],
  ['run_unknown', 'unknown'],
]);

const TRIGGER_RUN_BATCH_CHUNK_SIZE = 500;

export interface TriggerRunLookupRow {
  readonly id: string;
  readonly caseId: string;
  readonly status: string;
  readonly reason: string | null;
}

export interface ProjectCompactCaseOptions {
  readonly triggerRunMap?: ReadonlyMap<string, TriggerRunLookupRow>;
}

interface PreparedCompactCase {
  readonly row: Record<string, unknown>;
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly state: CaseState;
  readonly reason: string | null;
  readonly segment: number;
  readonly revision: number;
  readonly activeRunCount: number;
  readonly unresolvedRunIds: readonly string[];
  readonly effectiveVis: BlindVisibilityContext;
  readonly rawExit: CaseExitProjection | null;
  readonly candidateTriggerRunId: string | undefined;
}

function extractCandidateTriggerRunId(rawExit: CaseExitProjection): string | undefined {
  if (typeof rawExit.triggerRunId === 'string' && rawExit.triggerRunId.trim().length > 0) {
    return rawExit.triggerRunId.trim();
  }
  const anchor = rawExit.anchor as { readonly sourceRunId?: unknown } | undefined;
  if (typeof anchor?.sourceRunId === 'string' && anchor.sourceRunId.trim().length > 0) {
    return anchor.sourceRunId.trim();
  }
  return undefined;
}

/** 从已查询的 runs 行构造触发 Run 归因映射表（供详情查询直接复用 runRows，零新增 SQL）。 */
export function buildTriggerRunMapFromRows(
  rows: readonly Record<string, unknown>[],
): Map<string, TriggerRunLookupRow> {
  const map = new Map<string, TriggerRunLookupRow>();
  for (const row of rows) {
    const id = typeof row['id'] === 'string' ? row['id'] : '';
    const caseId = typeof row['case_id'] === 'string' ? row['case_id'] : '';
    if (id.length === 0 || caseId.length === 0) continue;
    map.set(id, {
      id,
      caseId,
      status: String(row['status']),
      reason: (row['reason'] as string | null) ?? null,
    });
  }
  return map;
}

/** 分块批量查询异常出口候选来源 Run（仅取 id/case_id/status/reason，防超 SQLite 参数上限，彻底消除 N+1）。 */
export function loadTriggerRunsBatch(
  db: SqliteDatabaseLike,
  runIds: Iterable<string>,
): Map<string, TriggerRunLookupRow> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of runIds) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  const map = new Map<string, TriggerRunLookupRow>();
  if (uniqueIds.length === 0) return map;

  for (let i = 0; i < uniqueIds.length; i += TRIGGER_RUN_BATCH_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + TRIGGER_RUN_BATCH_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, case_id, status, reason FROM runs WHERE id IN (${placeholders})`,
      )
      .all(...chunk) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = String(row['id']);
      map.set(id, {
        id,
        caseId: String(row['case_id']),
        status: String(row['status']),
        reason: (row['reason'] as string | null) ?? null,
      });
    }
  }
  return map;
}

function resolveTriggerRunAttribution(input: {
  readonly db: SqliteDatabaseLike;
  readonly caseId: string;
  readonly rawExit: CaseExitProjection;
  readonly effectiveVis: BlindVisibilityContext;
  readonly triggerRunMap?: ReadonlyMap<string, TriggerRunLookupRow>;
}): {
  readonly triggerRunId?: string;
  readonly triggerRunStatus?: string;
  readonly triggerRunReason?: string | null;
} {
  const expectedRunStatus = FAULT_EXIT_EXPECTED_RUN_STATUS.get(input.rawExit.reason);
  if (!expectedRunStatus) return {};

  const candidateRunId = extractCandidateTriggerRunId(input.rawExit);
  if (!candidateRunId) return {};

  // 严格按盲审传递闭包 hiddenRunIds 精确屏蔽，绝不暴露隐藏 Run ID，也不对 blockingBlind.blocked 一刀切误伤已公开历史
  if (input.effectiveVis.hiddenRunIds.has(candidateRunId)) {
    return {};
  }

  let triggerRun: TriggerRunLookupRow | undefined;
  if (input.triggerRunMap !== undefined) {
    triggerRun = input.triggerRunMap.get(candidateRunId);
  } else {
    // 独立单测直接调用 projectCompactCase 且未传预查映射时的按需单次兜底
    const row = input.db
      .prepare(`SELECT id, case_id, status, reason FROM runs WHERE id = ?`)
      .get(candidateRunId) as Record<string, unknown> | undefined;
    if (row) {
      triggerRun = {
        id: String(row['id']),
        caseId: String(row['case_id']),
        status: String(row['status']),
        reason: (row['reason'] as string | null) ?? null,
      };
    }
  }

  // 非同案或不存在的来源 Run 绝不跨案归因
  if (!triggerRun || triggerRun.caseId !== input.caseId) {
    return {};
  }

  // 严格同态匹配：防止多人续谈最后结算的 completed 成员被误归因为异常子因
  if (triggerRun.status !== expectedRunStatus) {
    return { triggerRunId: candidateRunId };
  }

  return {
    triggerRunId: candidateRunId,
    triggerRunStatus: triggerRun.status,
    triggerRunReason: triggerRun.reason,
  };
}

function prepareCompactCase(
  db: SqliteDatabaseLike,
  row: Record<string, unknown>,
  vis?: BlindVisibilityContext,
): PreparedCompactCase {
  const caseId = String(row['id']);
  const state = row['state'] as CaseState;
  const reason = (row['reason'] as string | null) ?? null;
  const segment = Number(row['segment']);
  const revision = Number(row['revision']);
  const template = row['template'] as CaseTemplate;
  const config = parseJsonObject(row['config_json'] as string);

  const activeCountRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs
       WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
    )
    .get(caseId) as { cnt?: number } | undefined;
  const activeRunCount = Number(activeCountRow?.cnt ?? 0);

  const unresolvedRows = db
    .prepare(
      `SELECT id FROM runs
       WHERE case_id = ? AND status = 'unknown' AND released_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId) as Array<{ id: string }>;
  const unresolvedRunIds = unresolvedRows.map((r) => r.id);

  const effectiveVis = vis ?? buildBlindVisibilityContext(db, caseId);
  const rawExit = resolveCaseExitEnvelope(
    db,
    caseId,
    template,
    config,
    segment,
    revision,
    Number(row['current_v']),
    Number(row['current_q']),
    activeRunCount,
    state,
    reason,
    unresolvedRunIds,
    effectiveVis.blockingBlind,
  );

  const candidateTriggerRunId =
    rawExit &&
    state !== 'running' &&
    FAULT_EXIT_EXPECTED_RUN_STATUS.has(rawExit.reason)
      ? extractCandidateTriggerRunId(rawExit)
      : undefined;

  return {
    row,
    caseId,
    template,
    state,
    reason,
    segment,
    revision,
    activeRunCount,
    unresolvedRunIds,
    effectiveVis,
    rawExit,
    candidateTriggerRunId,
  };
}

function finalizeCompactCase(
  db: SqliteDatabaseLike,
  prepared: PreparedCompactCase,
  triggerRunMap?: ReadonlyMap<string, TriggerRunLookupRow>,
): BoardCompactCaseProjection {
  const {
    row,
    caseId,
    template,
    state,
    reason,
    segment,
    revision,
    activeRunCount,
    unresolvedRunIds,
    effectiveVis,
    rawExit,
  } = prepared;

  let boardExit: BoardCaseExitProjection | null = null;
  if (rawExit && state !== 'running') {
    const effectiveUnresolved = rawExit.unresolvedRunIds ?? unresolvedRunIds;
    const triggerAttribution = resolveTriggerRunAttribution({
      db,
      caseId,
      rawExit,
      effectiveVis,
      triggerRunMap,
    });
    boardExit = {
      class: rawExit.class ?? rawExit.exitClass,
      reason: rawExit.reason,
      ...(rawExit.anchor !== undefined
        ? { anchor: rawExit.anchor as unknown as Readonly<Record<string, unknown>> }
        : {}),
      segment: rawExit.segment ?? segment,
      revision: rawExit.revision ?? revision,
      activeRunCount: rawExit.activeRunCount ?? activeRunCount,
      unresolvedRunIds: effectiveUnresolved,
      suggestedActions: normalizeBoardSuggestedActions(
        rawExit.suggestedActions,
        effectiveUnresolved,
      ),
      ...triggerAttribution,
    };
  }

  return {
    caseId,
    template,
    projectId: String(row['project_id']),
    projectRoot: String(row['project_root']),
    title: String(row['title']),
    state,
    reason,
    revision,
    segment,
    waitId: `${caseId}.s${segment}`,
    remainingRuns: Number(row['remaining_runs']),
    blindReviewPending: effectiveVis.blindReviewPending,
    blockingBlind: effectiveVis.blockingBlind,
    unresolvedRunIds,
    exit: boardExit,
    activeRunCount,
    conversationId: (row['conversation_id'] as string | null) ?? null,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    closedAt: (row['closed_at'] as string | null) ?? null,
  };
}

/** 看板 Case 列表紧凑投影（projectCompactCase），支持页级复用 BlindVisibilityContext 与预查触发 Run 映射。 */
export function projectCompactCase(
  db: SqliteDatabaseLike,
  row: Record<string, unknown>,
  vis?: BlindVisibilityContext,
  options?: ProjectCompactCaseOptions,
): BoardCompactCaseProjection {
  const prepared = prepareCompactCase(db, row, vis);
  return finalizeCompactCase(db, prepared, options?.triggerRunMap);
}

/** 页级批量投影看板 Case 列表：按页收集本页异常出口候选来源 Run ID，单次分块批量回填，零新增 N+1。 */
export function projectCompactCasesBatch(
  db: SqliteDatabaseLike,
  rows: readonly Record<string, unknown>[],
  getVis: (caseId: string) => BlindVisibilityContext,
): BoardCompactCaseProjection[] {
  if (rows.length === 0) return [];
  const preparedList = rows.map((row) =>
    prepareCompactCase(db, row, getVis(String(row['id']))),
  );
  const candidateIds: string[] = [];
  for (const item of preparedList) {
    if (
      item.candidateTriggerRunId &&
      !item.effectiveVis.hiddenRunIds.has(item.candidateTriggerRunId)
    ) {
      candidateIds.push(item.candidateTriggerRunId);
    }
  }
  const triggerRunMap = loadTriggerRunsBatch(db, candidateIds);
  return preparedList.map((item) => finalizeCompactCase(db, item, triggerRunMap));
}
