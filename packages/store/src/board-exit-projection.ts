// packages/store/src/board-exit-projection.ts — 看板 Case 紧凑投影、异常出口批量触发 Run 归因与单轨出点投影

import {
  isActiveRunStatus,
  readV6ConfigFromCaseConfig,
  type BoardCaseExitProjection,
  type BoardCompactCaseProjection,
  type BoardEntityKind,
  type BoardRoomPolicy,
  type BoardWorkerMetaProjection,
  type BoardWorkerRuntimeState,
  type CaseState,
  type CaseTemplate,
  type V6CaseConfig,
  type V6WorkerConfig,
} from '@ovsr/protocol';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveCaseExitEnvelope, type CaseExitProjection } from './queries.ts';
import {
  buildBlindVisibilityContext,
  type BlindVisibilityContext,
} from './visibility.ts';
import { buildWorkerCandidateCaseIds } from './writes-worker.ts';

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
  readonly workerRuntimeStateMap?: ReadonlyMap<string, BoardWorkerRuntimeState>;
}

interface PreparedCompactCase {
  readonly row: Record<string, unknown>;
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly config: Readonly<Record<string, unknown>>;
  readonly v6Config: V6CaseConfig | null;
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

interface WorkerRuntimeLookupEntry {
  readonly workerId: string;
  readonly caseState: CaseState;
  readonly v6: V6WorkerConfig;
}

/** 分块批量聚合本页所有 V6 Worker 的跨房未释放占位，派生 runtimeState（零 N+1）。 */
function loadWorkerRuntimeStatesBatch(
  db: SqliteDatabaseLike,
  entries: readonly WorkerRuntimeLookupEntry[],
): Map<string, BoardWorkerRuntimeState> {
  const result = new Map<string, BoardWorkerRuntimeState>();
  if (entries.length === 0) return result;

  const workerIdSet = new Set<string>();
  const allCandidateIds = new Set<string>();
  for (const entry of entries) {
    workerIdSet.add(entry.workerId);
    for (const cid of buildWorkerCandidateCaseIds(entry.workerId, entry.v6)) {
      allCandidateIds.add(cid);
    }
  }

  const activeWorkers = new Set<string>();
  const unresolvedWorkers = new Set<string>();
  const candidateList = [...allCandidateIds];

  for (let i = 0; i < candidateList.length; i += TRIGGER_RUN_BATCH_CHUNK_SIZE) {
    const chunk = candidateList.slice(i, i + TRIGGER_RUN_BATCH_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT case_id, status,
                json_extract(execution_json, '$.workerInstanceId') AS worker_instance_id
         FROM runs
         WHERE case_id IN (${placeholders}) AND released_at IS NULL`,
      )
      .all(...chunk) as Array<{
      case_id: string;
      status: string;
      worker_instance_id: string | null;
    }>;

    for (const r of rows) {
      const ownerId =
        typeof r.worker_instance_id === 'string' && workerIdSet.has(r.worker_instance_id)
          ? r.worker_instance_id
          : workerIdSet.has(r.case_id)
            ? r.case_id
            : null;
      if (!ownerId) continue;
      if (isActiveRunStatus(r.status)) {
        activeWorkers.add(ownerId);
      } else {
        unresolvedWorkers.add(ownerId);
      }
    }
  }

  for (const entry of entries) {
    let runtimeState: BoardWorkerRuntimeState;
    if (activeWorkers.has(entry.workerId)) {
      runtimeState = 'busy';
    } else if (unresolvedWorkers.has(entry.workerId)) {
      runtimeState = 'unresolved';
    } else if (entry.caseState === 'closed') {
      runtimeState = 'retired';
    } else {
      runtimeState = 'idle';
    }
    result.set(entry.workerId, runtimeState);
  }
  return result;
}

function deriveLegacyV5Policy(template: CaseTemplate): BoardRoomPolicy | null {
  if (template === 'review_loop') return 'verify_loop';
  if (template === 'salon') return 'round_robin';
  if (template === 'consult') return 'gather';
  return null;
}

function extractCandidateTriggerRunId(rawExit: CaseExitProjection): string | undefined {
  if (typeof rawExit.anchor.sourceRunId === 'string' && rawExit.anchor.sourceRunId.trim().length > 0) {
    return rawExit.anchor.sourceRunId.trim();
  }
  if (typeof rawExit.triggerRunId === 'string' && rawExit.triggerRunId.trim().length > 0) {
    return rawExit.triggerRunId.trim();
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
  const v6Config = readV6ConfigFromCaseConfig(config);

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

  const effectiveVis = vis ?? buildBlindVisibilityContext(db, caseId, state);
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
    config,
    v6Config,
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
  workerRuntimeStateMap?: ReadonlyMap<string, BoardWorkerRuntimeState>,
): BoardCompactCaseProjection {
  const {
    row,
    caseId,
    template,
    config,
    v6Config,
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
    const triggerAttribution = resolveTriggerRunAttribution({
      db,
      caseId,
      rawExit,
      effectiveVis,
      triggerRunMap,
    });
    boardExit = {
      class: rawExit.class,
      reason: rawExit.reason,
      anchor: rawExit.anchor as unknown as Readonly<Record<string, unknown>>,
      segment: rawExit.segment,
      revision: rawExit.revision,
      activeRunCount: rawExit.activeRunCount,
      unresolvedRunIds: rawExit.unresolvedRunIds,
      suggestedActions: rawExit.suggestedActions,
      ...triggerAttribution,
    };
  }

  let entityKind: BoardEntityKind = 'legacy_v5';
  let policy: BoardRoomPolicy | null = deriveLegacyV5Policy(template);
  let blind: boolean | undefined = config['independentReview'] === true ? true : undefined;
  let workerMeta: BoardWorkerMetaProjection | undefined;

  if (v6Config?.kind === 'worker') {
    entityKind = 'worker';
    policy = null;
    blind = undefined;
    const runtimeState =
      workerRuntimeStateMap?.get(caseId) ??
      loadWorkerRuntimeStatesBatch(db, [{ workerId: caseId, caseState: state, v6: v6Config }]).get(
        caseId,
      ) ??
      (state === 'closed' ? 'retired' : activeRunCount > 0 ? 'busy' : unresolvedRunIds.length > 0 ? 'unresolved' : 'idle');
    workerMeta = {
      keep: v6Config.keep,
      runtimeState,
      profile: v6Config.profile,
      adapter: v6Config.adapter,
      leasedCaseId: v6Config.leasedCaseId,
      leasedMemberId: v6Config.leasedMemberId,
    };
  } else if (v6Config?.kind === 'room') {
    entityKind = 'room';
    policy = v6Config.policy ?? 'gather';
    blind = v6Config.blind;
  }

  return {
    caseId,
    template,
    entityKind,
    policy,
    ...(blind !== undefined ? { blind } : {}),
    ...(workerMeta ? { workerMeta } : {}),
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

/** 看板 Case 列表紧凑投影（projectCompactCase），支持页级复用 BlindVisibilityContext、触发 Run 与 Worker 运行态预查映射。 */
export function projectCompactCase(
  db: SqliteDatabaseLike,
  row: Record<string, unknown>,
  vis?: BlindVisibilityContext,
  options?: ProjectCompactCaseOptions,
): BoardCompactCaseProjection {
  const prepared = prepareCompactCase(db, row, vis);
  return finalizeCompactCase(db, prepared, options?.triggerRunMap, options?.workerRuntimeStateMap);
}

/** 页级批量投影看板 Case 列表：按页合并本页异常出口候选来源 Run ID 与 V6 Worker 跨房占位，分块批量回填，零新增 N+1。 */
export function projectCompactCasesBatch(
  db: SqliteDatabaseLike,
  rows: readonly Record<string, unknown>[],
  getVis: (caseId: string, caseState: string) => BlindVisibilityContext,
): BoardCompactCaseProjection[] {
  if (rows.length === 0) return [];
  const preparedList = rows.map((row) =>
    prepareCompactCase(db, row, getVis(String(row['id']), String(row['state']))),
  );
  const candidateIds: string[] = [];
  const workerEntries: WorkerRuntimeLookupEntry[] = [];
  for (const item of preparedList) {
    if (item.candidateTriggerRunId) {
      candidateIds.push(item.candidateTriggerRunId);
    }
    if (item.v6Config?.kind === 'worker') {
      workerEntries.push({
        workerId: item.caseId,
        caseState: item.state,
        v6: item.v6Config,
      });
    }
  }
  const triggerRunMap = loadTriggerRunsBatch(db, candidateIds);
  const workerRuntimeStateMap = loadWorkerRuntimeStatesBatch(db, workerEntries);
  return preparedList.map((item) =>
    finalizeCompactCase(db, item, triggerRunMap, workerRuntimeStateMap),
  );
}
