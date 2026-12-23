// packages/store/src/queries.ts — 核心只读查询投影（queryRequest / Status / Detail / 键集分页 list / listProjects）

import {
  ContractError,
  ERROR_CODES,
  buildExitEnvelope,
  buildProtocolExitEnvelope,
  normalizeLegacyProtocolReason,
  normalizeLegacyWaitingExit,
  parseExitFact,
  parseProtocolExitFact,
  type BlockingBlindProjection,
  type CaseState,
  type CaseTemplate,
  type PendingWake,
  type PendingWakeEntryPort,
  type PostKind,
  type ProtocolSuggestedAction,
  type RunAccess,
  type RunStatus,
  type SendState,
  type StopEvidence,
  type StoreActivityCountsPort,
} from '@ovsr/protocol';
import {
  parseJsonArray,
  parseJsonObject,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { parseReturnHolds } from './return-holds.ts';
import {
  buildBlindVisibilityContext,
  filterPostForViewer,
  filterRunDetailForViewer,
  filterRunStatusForViewer,
  sanitizeControlPayloadForExternal,
  sanitizeMemberForExternal,
  type BlindVisibilityContext,
  type VisibilityViewer,
} from './visibility.ts';
import type {
  CaseDetailReadOptions,
  CaseDetailView,
  CaseExitProjection,
  CaseStatusView,
  KeysetPage,
  ListCasesOptions,
  ListRunsOptions,
  PostView,
  ProjectSummaryView,
  RequestQueryView,
  RunDetailView,
  RunStatusView,
  WorkspaceView,
} from './queries-types.ts';

export type {
  CaseDetailReadOptions,
  CaseDetailView,
  CaseExitProjection,
  CaseStatusView,
  KeysetPage,
  ListCasesOptions,
  ListRunsOptions,
  PostView,
  ProjectSummaryView,
  RequestQueryView,
  RunDetailView,
  RunStatusView,
  WorkspaceView,
} from './queries-types.ts';

interface CursorPayload {
  readonly updatedAt: string;
  readonly id: string;
}

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): CursorPayload | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorPayload>;
    if (typeof parsed.updatedAt === 'string' && typeof parsed.id === 'string') {
      return { updatedAt: parsed.updatedAt, id: parsed.id };
    }
  } catch {
    // 交给下方统一报 INVALID_INPUT
  }
  throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法的分页游标：${cursor}`);
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '分页 limit 必须为 1–100 的整数。');
  }
  return limit;
}

function mapRunRowToStatus(row: Record<string, unknown>): RunStatusView {
  const resultObj =
    typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null;
  const rawEvidence = resultObj?.['stopEvidence'];
  const stopEvidence =
    rawEvidence && typeof rawEvidence === 'object' ? (rawEvidence as StopEvidence) : null;
  const status = row['status'] as RunStatus;
  const releasedAt = (row['released_at'] as string | null) ?? null;

  return {
    runId: String(row['id']),
    caseId: String(row['case_id']),
    segment: Number(row['segment']),
    memberId: String(row['member_id']),
    adapter: String(row['adapter']),
    purpose: String(row['purpose']),
    access: row['access'] as RunAccess,
    instanceId: String(row['instance_id']),
    status,
    reason: (row['reason'] as string | null) ?? null,
    sendState: row['send_state'] as SendState,
    activityText: (row['activity_text'] as string | null) ?? null,
    isUnresolvedUnknown: status === 'unknown' && releasedAt === null,
    stopEvidence,
    createdAt: String(row['created_at']),
    startedAt: (row['started_at'] as string | null) ?? null,
    updatedAt: String(row['updated_at']),
    endedAt: (row['ended_at'] as string | null) ?? null,
    releasedAt,
  };
}

function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceView {
  return {
    id: String(row['id']),
    checkoutKey: String(row['checkout_key']),
    checkoutRoot: String(row['checkout_root']),
    repoKey: String(row['repo_key']),
    kind: String(row['kind']),
    baseCommit: (row['base_commit'] as string | null) ?? null,
    ownerCaseId: (row['owner_case_id'] as string | null) ?? null,
    writerRunId: (row['writer_run_id'] as string | null) ?? null,
    lifecycle: parseJsonObject(row['lifecycle_json'] as string),
  };
}

/** 核验单条评审回复是否无动作错误且显式 complete.approve（用于历史 review_completed 保守追认）。 */
function isReplyExplicitApprove(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as Record<string, unknown>;
  if (obj['actionError']) return false;
  const payload =
    obj['payload'] && typeof obj['payload'] === 'object'
      ? (obj['payload'] as Record<string, unknown>)
      : obj;
  if (payload['actionError']) return false;

  const pa = (obj['parsedAction'] ?? payload['parsedAction']) as Record<string, unknown> | undefined;
  if (pa && typeof pa === 'object') {
    if (pa['ok'] !== true || pa['implicit'] === true) return false;
    const act = pa['action'] as Record<string, unknown> | undefined;
    return act?.['action'] === 'complete' && act?.['outcome'] === 'approve';
  }
  const ovsr = (obj['ovsrAction'] ?? payload['ovsrAction']) as Record<string, unknown> | undefined;
  if (ovsr && typeof ovsr === 'object') {
    return ovsr['valid'] !== false && ovsr['implicit'] !== true && ovsr['action'] === 'complete' && ovsr['outcome'] === 'approve';
  }
  return obj['implicit'] !== true && obj['action'] === 'complete' && obj['outcome'] === 'approve';
}

/** 核验历史 review_completed 对应的非 ask_gather 广播是否非空且全员无动作错误、显式 complete.approve。 */
function checkGatherAllExplicitlyApproved(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  broadcastPostId?: number,
): { readonly broadcastPostId?: number; readonly allApproved: boolean } {
  // 严禁跨 segment 回退查询历史广播，避免旧段批准污染新段裁决
  const row = broadcastPostId
    ? (db
        .prepare(`SELECT id, ref_post_id, payload_json FROM posts WHERE id = ? AND case_id = ? AND kind = 'gather'`)
        .get(broadcastPostId, caseId) as { id: number; ref_post_id: number | null; payload_json: string } | undefined)
    : (db
        .prepare(
          `SELECT id, ref_post_id, payload_json FROM posts
           WHERE case_id = ? AND segment = ? AND kind = 'gather'
             AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'
           ORDER BY id DESC LIMIT 1`,
        )
        .get(caseId, segment) as { id: number; ref_post_id: number | null; payload_json: string } | undefined);

  if (!row) return { allApproved: false };
  const gp = parseJsonObject(row.payload_json);
  if (gp['kind'] === 'ask_gather') return { allApproved: false };

  let replies: unknown[] = Array.isArray(gp['replies']) ? gp['replies'] : [];
  if (replies.length === 0 && row.ref_post_id) {
    const replyRows = db
      .prepare(`SELECT payload_json FROM posts WHERE case_id = ? AND kind = 'reply' AND ref_post_id = ?`)
      .all(caseId, row.ref_post_id) as Array<{ payload_json: string }>;
    replies = replyRows.map((r) => parseJsonObject(r.payload_json));
  }

  return {
    broadcastPostId: row.id,
    allApproved: replies.length > 0 && replies.every((r) => isReplyExplicitApprove(r)),
  };
}

function resolveCaseExitEnvelope(
  db: SqliteDatabaseLike,
  caseId: string,
  template: CaseTemplate,
  config: Readonly<Record<string, unknown>>,
  segment: number,
  revision: number,
  activeRunCount: number,
  state: CaseState,
  reason: string | null,
  unresolvedRunIds: readonly string[],
  blockingBlind: BlockingBlindProjection,
): CaseExitProjection | null {
  if (state === 'running') return null;

  // 严格限定本 segment 最近携带 exit 的控制帖，严禁跨 segment 串台
  const latestExitControl = db
    .prepare(
      `SELECT payload_json, receipt_json FROM posts
       WHERE case_id = ? AND segment = ? AND kind = 'control'
         AND (
           json_extract(payload_json, '$.exit') IS NOT NULL
           OR json_extract(receipt_json, '$.exit') IS NOT NULL
           OR json_extract(payload_json, '$.exitFact') IS NOT NULL
           OR json_extract(receipt_json, '$.exitFact') IS NOT NULL
         )
       ORDER BY id DESC LIMIT 1`,
    )
    .get(caseId, segment) as { payload_json: string; receipt_json: string } | undefined;

  let rawExit: unknown;
  let rawProtocolExit: unknown;
  if (latestExitControl) {
    const payload = parseJsonObject(latestExitControl.payload_json);
    const receipt = parseJsonObject(latestExitControl.receipt_json);
    rawExit = payload['exitFact'] ?? receipt['exitFact'];
    rawProtocolExit = payload['exit'] ?? receipt['exit'];
  }

  const parsedProto = parseProtocolExitFact(rawProtocolExit);
  if (parsedProto) {
    // 历史 review_completed / rework_completed 统一经 legacy-compat.ts 读边界归一化并核验 gather 广播全员显式 approve
    let effectiveFact = parsedProto;
    if (parsedProto.reason === 'review_completed' || parsedProto.reason === 'rework_completed') {
      const approveCheck =
        parsedProto.reason === 'review_completed'
          ? checkGatherAllExplicitlyApproved(db, caseId, segment, parsedProto.anchor.broadcastPostId)
          : { broadcastPostId: parsedProto.anchor.broadcastPostId, allApproved: false };
      const normalized = normalizeLegacyProtocolReason({
        reason: parsedProto.reason,
        stage: parsedProto.anchor.stage,
        allReviewersExplicitlyApproved: approveCheck.allApproved,
        broadcastPostId: parsedProto.anchor.broadcastPostId ?? approveCheck.broadcastPostId,
      });
      effectiveFact = {
        class: normalized.class,
        reason: normalized.reason,
        anchor: {
          ...parsedProto.anchor,
          ...(normalized.anchor.broadcastPostId ? { broadcastPostId: normalized.anchor.broadcastPostId } : {}),
        },
      };
    }

    const isBlindConsultAsk =
      effectiveFact.reason === 'ask_human' &&
      template === 'consult' &&
      config['independentReview'] === true;
    const env = buildProtocolExitEnvelope({
      fact: effectiveFact,
      segment,
      revision,
      activeRunCount,
      unresolvedRunIds,
      blindReadyToPublish: blockingBlind.state === 'ready_to_publish',
      isBlindOrMultiAskHuman: isBlindConsultAsk,
    });
    return {
      class: env.class,
      exitClass: env.class,
      reason: env.reason,
      anchor: env.anchor,
      segment: env.segment,
      revision: env.revision,
      activeRunCount: env.activeRunCount,
      suggestedActions: env.suggestedActions as readonly ProtocolSuggestedAction[],
      ...(effectiveFact.anchor.sourceRunId ? { triggerRunId: effectiveFact.anchor.sourceRunId } : {}),
      ...(env.unresolvedRunIds.length > 0 ? { unresolvedRunIds: env.unresolvedRunIds } : {}),
    };
  }

  const parsed = parseExitFact(rawExit);
  if (parsed) {
    const refreshedFact = {
      v: 1 as const,
      exitClass: parsed.exitClass,
      reason: parsed.reason,
      ...(parsed.triggerRunId !== undefined ? { triggerRunId: parsed.triggerRunId } : {}),
      ...(parsed.action !== undefined ? { action: parsed.action } : {}),
      ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
      ...(parsed.stoppedDuringSettlement ? { stoppedDuringSettlement: true } : {}),
      ...(unresolvedRunIds.length > 0 ? { unresolvedRunIds } : {}),
    };
    if (state === 'waiting') {
      const approveCheck =
        refreshedFact.reason === 'review_completed'
          ? checkGatherAllExplicitlyApproved(db, caseId, segment)
          : { allApproved: false };
      return normalizeLegacyWaitingExit({
        rawExit: refreshedFact,
        caseReason: reason,
        unresolvedRunIds,
        allReviewersExplicitlyApproved: approveCheck.allApproved,
      });
    }
    return buildExitEnvelope(refreshedFact);
  }

  if (state === 'waiting') {
    const approveCheck =
      reason === 'review_completed'
        ? checkGatherAllExplicitlyApproved(db, caseId, segment)
        : { allApproved: false };
    return normalizeLegacyWaitingExit({
      rawExit: undefined,
      caseReason: reason,
      unresolvedRunIds,
      allReviewersExplicitlyApproved: approveCheck.allApproved,
    });
  }

  return buildExitEnvelope({
    v: 1,
    exitClass: 'converged',
    reason: reason ?? 'closed',
    ...(unresolvedRunIds.length > 0 ? { unresolvedRunIds } : {}),
  });
}

function mapCaseRowToStatus(db: SqliteDatabaseLike, row: Record<string, unknown>): CaseStatusView {
  const caseId = String(row['id']);
  const state = row['state'] as CaseState;
  const reason = (row['reason'] as string | null) ?? null;
  const segment = Number(row['segment']);
  const revision = Number(row['revision']);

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
  const vis = buildBlindVisibilityContext(db, caseId);
  const template = row['template'] as CaseTemplate;
  const config = parseJsonObject(row['config_json'] as string);
  const exit = resolveCaseExitEnvelope(
    db,
    caseId,
    template,
    config,
    segment,
    revision,
    activeRunCount,
    state,
    reason,
    unresolvedRunIds,
    vis.blockingBlind,
  );

  return {
    caseId,
    template: row['template'] as CaseTemplate,
    projectId: String(row['project_id']),
    projectRoot: String(row['project_root']),
    title: String(row['title']),
    state,
    reason,
    revision,
    segment,
    waitId: `${caseId}.s${segment}`,
    remainingRuns: Number(row['remaining_runs']),
    currentV: Number(row['current_v']),
    currentQ: Number(row['current_q']),
    activeRunCount,
    unresolvedRunIds,
    blindReviewPending: vis.blindReviewPending,
    blockingBlind: vis.blockingBlind,
    exit,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    closedAt: (row['closed_at'] as string | null) ?? null,
  };
}

export function queryRequestRead(
  db: SqliteDatabaseLike,
  requestId: string,
  viewer: VisibilityViewer = 'external',
): RequestQueryView | null {
  const row = db
    .prepare(
      `SELECT id, case_id, segment, request_id, payload_json, receipt_json, created_at
       FROM posts WHERE request_id = ?`,
    )
    .get(requestId) as
    | {
        id: number;
        case_id: string;
        segment: number;
        request_id: string;
        payload_json: string;
        receipt_json: string;
        created_at: string;
      }
    | undefined;

  if (!row) return null;
  const rawPayload = parseJsonObject(row.payload_json);
  const payload =
    viewer === 'internal_gather' ? rawPayload : sanitizeControlPayloadForExternal(rawPayload);
  const receipt = parseJsonObject(row.receipt_json);

  return {
    requestId: row.request_id,
    postId: row.id,
    caseId: row.case_id,
    segment: row.segment,
    action: typeof rawPayload['action'] === 'string' ? rawPayload['action'] : null,
    pending: receipt['pending'] === true,
    payload,
    receipt,
    createdAt: row.created_at,
  };
}

export function queryRunStatusRead(
  db: SqliteDatabaseLike,
  runId: string,
  viewer: VisibilityViewer = 'external',
): RunStatusView | null {
  const row = db
    .prepare(`SELECT * FROM runs WHERE id = ?`)
    .get(runId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const view = mapRunRowToStatus(row);
  if (viewer === 'internal_gather') return view;
  const ctx = buildBlindVisibilityContext(db, view.caseId);
  return filterRunStatusForViewer(view, ctx, viewer);
}

export function queryCaseStatusRead(
  db: SqliteDatabaseLike,
  caseId: string,
): CaseStatusView | null {
  const row = db
    .prepare(`SELECT * FROM cases WHERE id = ?`)
    .get(caseId) as Record<string, unknown> | undefined;
  return row ? mapCaseRowToStatus(db, row) : null;
}

export function queryRunDetailRead(
  db: SqliteDatabaseLike,
  runId: string,
  viewer: VisibilityViewer = 'external',
): RunDetailView | null {
  const row = db
    .prepare(`SELECT * FROM runs WHERE id = ?`)
    .get(runId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const statusView = mapRunRowToStatus(row);
  const workspaceId = (row['workspace_id'] as string | null) ?? null;
  let workspace: WorkspaceView | null = null;
  if (workspaceId) {
    const wsRow = db
      .prepare(`SELECT * FROM workspaces WHERE id = ?`)
      .get(workspaceId) as Record<string, unknown> | undefined;
    workspace = wsRow ? mapWorkspaceRow(wsRow) : null;
  }

  const rawDetail: RunDetailView = {
    ...statusView,
    triggerPostId: row['trigger_post_id'] !== null ? Number(row['trigger_post_id']) : null,
    workspaceId,
    sessionKey: (row['session_key'] as string | null) ?? null,
    memoryKey: (row['memory_key'] as string | null) ?? null,
    turnId: (row['turn_id'] as string | null) ?? null,
    input: parseJsonObject(row['input_json'] as string),
    execution: parseJsonObject(row['execution_json'] as string),
    binding: parseJsonObject(row['binding_json'] as string),
    result:
      typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null,
    workspace,
  };

  if (viewer === 'internal_gather') return rawDetail;
  const ctx = buildBlindVisibilityContext(db, statusView.caseId);
  return filterRunDetailForViewer(rawDetail, ctx, viewer);
}

export function queryWorkspaceRead(
  db: SqliteDatabaseLike,
  workspaceId: string,
): WorkspaceView | null {
  const row = db
    .prepare(`SELECT * FROM workspaces WHERE id = ?`)
    .get(workspaceId) as Record<string, unknown> | undefined;
  return row ? mapWorkspaceRow(row) : null;
}

export function queryCaseDetailRead(
  db: SqliteDatabaseLike,
  caseId: string,
  options?: CaseDetailReadOptions,
): CaseDetailView | null {
  const row = db
    .prepare(`SELECT * FROM cases WHERE id = ?`)
    .get(caseId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const viewer: VisibilityViewer = options?.viewer ?? 'external';
  const afterPostId = options?.afterPostId ?? 0;
  if (!Number.isInteger(afterPostId) || afterPostId < 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'afterPostId 必须为非负整数。');
  }
  const postLimit = options?.limit ?? 100;
  if (!Number.isInteger(postLimit) || postLimit < 1 || postLimit > 500) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case_detail limit 必须为 1–500 整数。');
  }

  // 单一盲审上下文必须基于完整 Case 构造，绝不依赖分页切片
  const vis = buildBlindVisibilityContext(db, caseId);
  const statusView = mapCaseRowToStatus(db, row);
  const runRows = db
    .prepare(`SELECT * FROM runs WHERE case_id = ? ORDER BY segment ASC, created_at ASC, id ASC`)
    .all(caseId) as Array<Record<string, unknown>>;
  const postRows = db
    .prepare(`SELECT * FROM posts WHERE case_id = ? AND id > ? ORDER BY id ASC LIMIT ?`)
    .all(caseId, afterPostId, postLimit) as Array<Record<string, unknown>>;
  const wsRows = db
    .prepare(
      `SELECT DISTINCT w.* FROM workspaces w
       LEFT JOIN runs r ON r.workspace_id = w.id
       WHERE w.owner_case_id = ? OR r.case_id = ?
       ORDER BY w.id ASC`,
    )
    .all(caseId, caseId) as Array<Record<string, unknown>>;

  const mappedPosts: PostView[] = postRows.map((p) => {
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

  // compact 模式取当前分页结果末 12 帖
  const finalPosts =
    options?.detail === 'compact' && mappedPosts.length > 12
      ? mappedPosts.slice(mappedPosts.length - 12)
      : mappedPosts;

  const rawMembers = parseJsonArray<Record<string, unknown>>(row['members_json'] as string);
  const filteredMembers =
    viewer === 'internal_gather'
      ? rawMembers
      : rawMembers.map((m) => sanitizeMemberForExternal(m));

  return {
    ...statusView,
    brief: String(row['brief']),
    actorSubject: (row['actor_subject'] as string | null) ?? null,
    conversationId: (row['conversation_id'] as string | null) ?? null,
    config: parseJsonObject(row['config_json'] as string),
    members: filteredMembers,
    returnHolds: parseReturnHolds(row['return_holds_json'] as string),
    runs: runRows.map((r) => filterRunStatusForViewer(mapRunRowToStatus(r), vis, viewer)),
    posts: finalPosts,
    workspaces: wsRows.map(mapWorkspaceRow),
  };
}

export function listRunsRead(
  db: SqliteDatabaseLike,
  options: ListRunsOptions = {},
): KeysetPage<RunStatusView> {
  const limit = normalizeLimit(options.limit);
  const cursor = decodeCursor(options.cursor);
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.caseId) {
    conditions.push('case_id = ?');
    params.push(options.caseId);
  }
  if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  if (cursor) {
    conditions.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
    params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM runs ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`)
    .all(...params, limit + 1) as Array<Record<string, unknown>>;

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const visCache = new Map<string, BlindVisibilityContext>();
  const items = sliced.map((r) => {
    const view = mapRunRowToStatus(r);
    let ctx = visCache.get(view.caseId);
    if (!ctx) {
      ctx = buildBlindVisibilityContext(db, view.caseId);
      visCache.set(view.caseId, ctx);
    }
    return filterRunStatusForViewer(view, ctx, 'external');
  });
  const last = items[items.length - 1];

  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.runId) : null,
  };
}

export function listCasesRead(
  db: SqliteDatabaseLike,
  options: ListCasesOptions = {},
): KeysetPage<CaseStatusView> {
  const limit = normalizeLimit(options.limit);
  const cursor = decodeCursor(options.cursor);
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.projectId) {
    conditions.push('project_id = ?');
    params.push(options.projectId);
  }
  if (options.state) {
    conditions.push('state = ?');
    params.push(options.state);
  }
  if (cursor) {
    conditions.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
    params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM cases ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`)
    .all(...params, limit + 1) as Array<Record<string, unknown>>;

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const items = sliced.map((r) => mapCaseRowToStatus(db, r));
  const last = items[items.length - 1];

  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.caseId) : null,
  };
}

export function listProjectsRead(db: SqliteDatabaseLike): readonly ProjectSummaryView[] {
  const rows = db
    .prepare(
      `SELECT
         project_id,
         MAX(project_root) AS project_root,
         COUNT(*) AS case_count,
         SUM(CASE WHEN state != 'closed' THEN 1 ELSE 0 END) AS active_case_count,
         MAX(updated_at) AS last_updated_at
       FROM cases
       GROUP BY project_id
       ORDER BY last_updated_at DESC, project_id ASC`,
    )
    .all() as Array<{
    project_id: string;
    project_root: string;
    case_count: number;
    active_case_count: number;
    last_updated_at: string;
  }>;

  return rows.map((r) => ({
    projectId: r.project_id,
    projectRoot: r.project_root,
    caseCount: Number(r.case_count),
    activeCaseCount: Number(r.active_case_count),
    lastUpdatedAt: r.last_updated_at,
  }));
}

/** 扫描所有 Case 中尚未清除的 pendingWakes（供 Sidecar 启动补发 .done 信号）。 */
export function listPendingWakesRead(db: SqliteDatabaseLike): readonly PendingWakeEntryPort[] {
  const rows = db
    .prepare(`SELECT id, config_json FROM cases ORDER BY updated_at ASC, id ASC`)
    .all() as Array<{ id: string; config_json: string }>;

  const entries: PendingWakeEntryPort[] = [];
  for (const row of rows) {
    const config = parseJsonObject(row.config_json);
    const wakes = config['pendingWakes'];
    if (!Array.isArray(wakes)) continue;
    for (const raw of wakes) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Partial<PendingWake>;
      if (typeof obj.key === 'string' && (obj.scope === 'run' || obj.scope === 'segment')) {
        entries.push({ caseId: row.id, wake: obj as PendingWake });
      }
    }
  }
  return entries;
}

/** 精确 SQL COUNT(*) 聚合活跃 Run、running Case 与 waiting Case 数（无分页上限截断）。 */
export function getActivityCountsRead(db: SqliteDatabaseLike): StoreActivityCountsPort {
  const runRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('starting', 'running', 'stopping')`,
    )
    .get() as { cnt?: number } | undefined;
  const caseRow = db
    .prepare(
      `SELECT
         SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS active_cases,
         SUM(CASE WHEN state = 'waiting' THEN 1 ELSE 0 END) AS waiting_cases
       FROM cases`,
    )
    .get() as { active_cases?: number | null; waiting_cases?: number | null } | undefined;

  return {
    activeRuns: Number(runRow?.cnt ?? 0),
    activeCases: Number(caseRow?.active_cases ?? 0),
    waitingCases: Number(caseRow?.waiting_cases ?? 0),
  };
}
