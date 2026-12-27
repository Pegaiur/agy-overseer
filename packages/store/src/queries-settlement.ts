// packages/store/src/queries-settlement.ts — Case 结算权威选卷（双锚点优先级、零读盘 reportBytes 与异常隔离）

import {
  REVIEW_OUTCOMES,
  REWORK_OUTCOMES,
  resolveExecutionSummary,
  type ExecutionSummary,
  type ReviewOutcome,
  type ReworkOutcome,
  type SelectedReport,
} from '@ovsr/protocol';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { isEffectiveDeliveryPayload } from './legacy-payloads.ts';
import type { CaseStatusView } from './queries-types.ts';
import { buildBlindVisibilityContext, type BlindVisibilityContext } from './visibility.ts';
import { loadEffectiveDeliveryForCase } from './writes-resume-context.ts';

const REVIEW_OUTCOME_SET: ReadonlySet<string> = new Set(REVIEW_OUTCOMES);
const REWORK_OUTCOME_SET: ReadonlySet<string> = new Set(REWORK_OUTCOMES);

interface SelectedReportDraft {
  readonly kind: 'delivery' | 'reply';
  readonly memberId: string;
  readonly runId: string;
  readonly postId: number;
  readonly outcome?: ReviewOutcome | ReworkOutcome;
}

interface RawPostRow {
  readonly id: number;
  readonly case_id: string;
  readonly segment: number;
  readonly kind: string;
  readonly from_member: string | null;
  readonly ref_post_id: number | null;
  readonly source_run_id: string | null;
  readonly payload_json: string;
}

interface RawRunSummaryRow {
  readonly id: string;
  readonly adapter: string;
  readonly input_json: string;
  readonly execution_json: string;
  readonly binding_json: string;
  readonly result_json: string | null;
}

function asPlainRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

function asNonEmptyStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function extractExplicitCompleteOutcome(
  rawParsedAction: unknown,
  allowedOutcomes: ReadonlySet<string>,
): ReviewOutcome | ReworkOutcome | undefined {
  const pa = asPlainRecord(rawParsedAction);
  if (!pa) return undefined;
  if (pa['ok'] !== true || pa['implicit'] !== false) return undefined;
  const action = asPlainRecord(pa['action']);
  if (!action || action['action'] !== 'complete') return undefined;
  const outcome = asNonEmptyStr(action['outcome']);
  if (!outcome || !allowedOutcomes.has(outcome)) return undefined;
  return outcome as ReviewOutcome | ReworkOutcome;
}

function loadRunMetadataBatch(
  db: SqliteDatabaseLike,
  caseId: string,
  runIds: readonly string[],
): Map<string, { readonly reportBytes?: number; readonly executionSummary: ExecutionSummary }> {
  const uniqueIds = [...new Set(runIds.filter((id) => id.length > 0))];
  const out = new Map<
    string,
    { readonly reportBytes?: number; readonly executionSummary: ExecutionSummary }
  >();
  if (uniqueIds.length === 0) return out;

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, adapter, input_json, execution_json, binding_json, result_json
       FROM runs
       WHERE case_id = ? AND id IN (${placeholders})`,
    )
    .all(caseId, ...uniqueIds) as RawRunSummaryRow[];

  for (const row of rows) {
    const input = parseJsonObject(row.input_json);
    const execution = parseJsonObject(row.execution_json);
    const binding = parseJsonObject(row.binding_json);
    const executionSummary = resolveExecutionSummary({
      adapter: row.adapter,
      input,
      execution,
      binding,
    });
    let reportBytes: number | undefined;
    if (typeof row.result_json === 'string') {
      const resultObj = parseJsonObject(row.result_json);
      const rawBytes = resultObj['reportBytes'];
      if (typeof rawBytes === 'number' && Number.isSafeInteger(rawBytes) && rawBytes >= 0) {
        reportBytes = rawBytes;
      }
    }
    out.set(row.id, {
      ...(reportBytes !== undefined ? { reportBytes } : {}),
      executionSummary,
    });
  }
  return out;
}

/** 历史库兼容：current_q 优先按 Post ID 精确匹配；若未命中任何 question 帖（历史递增计数），退回同案最新 question 帖 ID。 */
function resolveEffectiveSolicitPostId(
  db: SqliteDatabaseLike,
  caseId: string,
  currentQ: number,
): number | null {
  if (currentQ <= 0) return null;
  const direct = db
    .prepare(`SELECT id FROM posts WHERE id = ? AND case_id = ? AND kind = 'question'`)
    .get(currentQ, caseId) as { id: number } | undefined;
  if (direct) return direct.id;

  const latest = db
    .prepare(`SELECT id FROM posts WHERE case_id = ? AND kind = 'question' ORDER BY id DESC LIMIT 1`)
    .get(caseId) as { id: number } | undefined;
  return latest ? latest.id : null;
}

function resolveBroadcastSelectedDrafts(
  db: SqliteDatabaseLike,
  status: CaseStatusView,
  broadcastPostId: number,
  vis: BlindVisibilityContext,
): readonly SelectedReportDraft[] | undefined {
  const anchor = status.exit!.anchor;
  const gatherRow = db
    .prepare(
      `SELECT id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json
       FROM posts WHERE id = ? AND case_id = ?`,
    )
    .get(broadcastPostId, status.caseId) as RawPostRow | undefined;
  if (!gatherRow || gatherRow.kind !== 'gather' || gatherRow.segment !== status.segment) {
    return undefined;
  }

  const gatherPayload = parseJsonObject(gatherRow.payload_json);
  // 排除 ask_gather 与局部公开/缺卷广播（incomplete: true 或非空 missingMembers）
  if (gatherPayload['kind'] === 'ask_gather') return undefined;
  if (gatherPayload['incomplete'] === true) return undefined;
  if (
    Array.isArray(gatherPayload['missingMembers']) &&
    gatherPayload['missingMembers'].length > 0
  ) {
    return undefined;
  }

  const refSolicitId = asPositiveInt(gatherRow.ref_post_id);
  if (refSolicitId === null) return undefined;
  if (anchor.solicitPostId !== undefined && refSolicitId !== anchor.solicitPostId) {
    return undefined;
  }
  if (status.currentQ > 0) {
    const effectiveQ = resolveEffectiveSolicitPostId(db, status.caseId, status.currentQ);
    if (effectiveQ !== null && refSolicitId !== effectiveQ) {
      return undefined;
    }
  }

  const solicitRow = db
    .prepare(`SELECT id, payload_json FROM posts WHERE id = ? AND case_id = ?`)
    .get(refSolicitId, status.caseId) as { id: number; payload_json: string } | undefined;
  if (!solicitRow) return undefined;

  const solicitPayload = parseJsonObject(solicitRow.payload_json);
  const isFormalReview = solicitPayload['stage'] === 'review' || anchor.stage === 'review';
  if (isFormalReview && status.currentV > 0) {
    const boundDeliveryId =
      asPositiveInt(gatherPayload['deliveryPostId']) ??
      asPositiveInt(solicitPayload['deliveryPostId']) ??
      anchor.deliveryPostId;
    const effectiveV =
      loadEffectiveDeliveryForCase(db, status.caseId, status.currentV, vis)?.postId ??
      status.currentV;
    if (boundDeliveryId !== undefined && boundDeliveryId !== effectiveV) {
      return undefined;
    }
  }

  const embeddedByPostId = new Map<number, Readonly<Record<string, unknown>>>();
  const rawEmbeddedReplies = Array.isArray(gatherPayload['replies']) ? gatherPayload['replies'] : [];
  for (const item of rawEmbeddedReplies) {
    const rec = asPlainRecord(item);
    const pid = asPositiveInt(rec?.['postId']);
    if (rec && pid !== null && !embeddedByPostId.has(pid)) {
      embeddedByPostId.set(pid, rec);
    }
  }

  const hasReplyPostIds = Array.isArray(gatherPayload['replyPostIds']);
  if (hasReplyPostIds) {
    const replyPostIds: number[] = [];
    const seen = new Set<number>();
    for (const rawId of gatherPayload['replyPostIds'] as unknown[]) {
      const pid = asPositiveInt(rawId);
      if (pid === null || seen.has(pid)) continue;
      seen.add(pid);
      replyPostIds.push(pid);
    }
    if (replyPostIds.length === 0) return undefined;

    // 不强制 reply.segment === status.segment，兼容原 Q 跨段补卷合法选中上段有效回复
    const ph = replyPostIds.map(() => '?').join(', ');
    const replyRows = db
      .prepare(
        `SELECT id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json
         FROM posts
         WHERE case_id = ? AND kind = 'reply' AND id IN (${ph})`,
      )
      .all(status.caseId, ...replyPostIds) as RawPostRow[];
    const rowById = new Map<number, RawPostRow>(replyRows.map((r) => [r.id, r]));

    const drafts: SelectedReportDraft[] = [];
    for (const pid of replyPostIds) {
      const postRow = rowById.get(pid);
      if (!postRow) continue;
      const embedded = embeddedByPostId.get(pid);
      const memberId = asNonEmptyStr(embedded?.['memberId']) ?? asNonEmptyStr(postRow.from_member);
      const runId = asNonEmptyStr(postRow.source_run_id) ?? asNonEmptyStr(embedded?.['runId']);
      if (!memberId || !runId) continue;

      let outcome: ReviewOutcome | ReworkOutcome | undefined;
      if (isFormalReview) {
        const postPayload = parseJsonObject(postRow.payload_json);
        const embeddedPayload = asPlainRecord(embedded?.['payload']);
        outcome =
          extractExplicitCompleteOutcome(postPayload['parsedAction'], REVIEW_OUTCOME_SET) ??
          extractExplicitCompleteOutcome(embeddedPayload?.['parsedAction'], REVIEW_OUTCOME_SET);
      }

      drafts.push({
        kind: 'reply',
        memberId,
        runId,
        postId: pid,
        ...(outcome ? { outcome } : {}),
      });
    }
    return drafts.length > 0 ? drafts : undefined;
  }

  // 历史仅内嵌 payload.replies：缺 postId 或 runId 时省略不可表达项，严禁拼造 ID
  if (rawEmbeddedReplies.length === 0) return undefined;
  const candidatePostIds: number[] = [];
  for (const item of rawEmbeddedReplies) {
    const rec = asPlainRecord(item);
    const pid = asPositiveInt(rec?.['postId']);
    if (pid !== null) candidatePostIds.push(pid);
  }
  const dbReplyById = new Map<number, RawPostRow>();
  if (candidatePostIds.length > 0) {
    const ph = candidatePostIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json
         FROM posts
         WHERE case_id = ? AND kind = 'reply' AND id IN (${ph})`,
      )
      .all(status.caseId, ...candidatePostIds) as RawPostRow[];
    for (const r of rows) dbReplyById.set(r.id, r);
  }

  const legacyDrafts: SelectedReportDraft[] = [];
  for (const item of rawEmbeddedReplies) {
    const rec = asPlainRecord(item);
    if (!rec) continue;
    const postId = asPositiveInt(rec['postId']);
    if (postId === null) continue;
    const postRow = dbReplyById.get(postId);
    const memberId = asNonEmptyStr(rec['memberId']) ?? asNonEmptyStr(postRow?.from_member);
    const runId = asNonEmptyStr(postRow?.source_run_id) ?? asNonEmptyStr(rec['runId']);
    if (!memberId || !runId) continue;

    let outcome: ReviewOutcome | ReworkOutcome | undefined;
    if (isFormalReview) {
      const dbPayload = postRow ? parseJsonObject(postRow.payload_json) : null;
      const embeddedPayload = asPlainRecord(rec['payload']);
      outcome =
        extractExplicitCompleteOutcome(dbPayload?.['parsedAction'], REVIEW_OUTCOME_SET) ??
        extractExplicitCompleteOutcome(embeddedPayload?.['parsedAction'], REVIEW_OUTCOME_SET);
    }

    legacyDrafts.push({
      kind: 'reply',
      memberId,
      runId,
      postId,
      ...(outcome ? { outcome } : {}),
    });
  }
  return legacyDrafts.length > 0 ? legacyDrafts : undefined;
}

function resolveDeliverySelectedDrafts(
  db: SqliteDatabaseLike,
  status: CaseStatusView,
  deliveryPostId: number,
  vis: BlindVisibilityContext,
): readonly SelectedReportDraft[] | undefined {
  const anchor = status.exit!.anchor;
  const row = db
    .prepare(
      `SELECT id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json
       FROM posts WHERE id = ? AND case_id = ?`,
    )
    .get(deliveryPostId, status.caseId) as RawPostRow | undefined;
  if (!row || row.kind !== 'delivery' || row.segment !== status.segment) {
    return undefined;
  }

  const payload = parseJsonObject(row.payload_json);
  // 复用 legacy-payloads.ts 单源有效交付判定（同时排除 effective: false 与 v4.3.0 isValidDelivery: false）
  if (!isEffectiveDeliveryPayload(payload)) return undefined;

  if (vis.hiddenPostIds.has(row.id) || (row.source_run_id !== null && vis.hiddenRunIds.has(row.source_run_id))) {
    return undefined;
  }

  const memberId = asNonEmptyStr(row.from_member);
  const runId = asNonEmptyStr(row.source_run_id);
  if (!memberId || !runId) return undefined;

  const isReworkDelivery = payload['stage'] === 'rework' || anchor.stage === 'rework';
  const outcome = isReworkDelivery
    ? extractExplicitCompleteOutcome(payload['parsedAction'], REWORK_OUTCOME_SET)
    : undefined;

  return [
    {
      kind: 'delivery',
      memberId,
      runId,
      postId: row.id,
      ...(outcome ? { outcome } : {}),
    },
  ];
}

function resolveSalonTurnSelectedDrafts(
  db: SqliteDatabaseLike,
  status: CaseStatusView,
  sourceRunId: string,
  vis: BlindVisibilityContext,
): readonly SelectedReportDraft[] | undefined {
  if (vis.hiddenRunIds.has(sourceRunId)) return undefined;

  const row = db
    .prepare(
      `SELECT id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json
       FROM posts
       WHERE case_id = ? AND segment = ? AND kind = 'reply' AND source_run_id = ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(status.caseId, status.segment, sourceRunId) as RawPostRow | undefined;
  if (!row || vis.hiddenPostIds.has(row.id)) return undefined;

  const payload = parseJsonObject(row.payload_json);
  if (payload['via'] === 'ask_reply' || payload['inline'] === true) return undefined;
  if (payload['stage'] !== undefined && payload['stage'] !== 'salon_turn') return undefined;

  const memberId = asNonEmptyStr(row.from_member);
  const runId = asNonEmptyStr(row.source_run_id);
  if (!memberId || !runId) return undefined;

  return [
    {
      kind: 'reply',
      memberId,
      runId,
      postId: row.id,
    },
  ];
}

function resolveCaseSelectedReportsInternal(
  db: SqliteDatabaseLike,
  status: CaseStatusView,
  preloadedVis?: BlindVisibilityContext,
): readonly SelectedReport[] | undefined {
  if (status.state === 'running' || !status.exit) return undefined;
  const anchor = status.exit.anchor;
  const vis = preloadedVis ?? buildBlindVisibilityContext(db, status.caseId, status.state);

  let drafts: readonly SelectedReportDraft[] | undefined;

  // 优先级 1：真实齐卷广播优先于交付锚点（一旦存在 broadcastPostId，由广播分支全权裁决，不回退 deliveryPostId）
  const broadcastPostId = asPositiveInt(anchor.broadcastPostId);
  if (broadcastPostId !== null) {
    drafts = resolveBroadcastSelectedDrafts(db, status, broadcastPostId, vis);
  } else {
    // 优先级 2：有效交付锚点
    const deliveryPostId = asPositiveInt(anchor.deliveryPostId);
    if (deliveryPostId !== null) {
      drafts = resolveDeliverySelectedDrafts(db, status, deliveryPostId, vis);
    } else if (anchor.stage === 'salon_turn') {
      // 优先级 3：公开沙龙收敛
      const sourceRunId = asNonEmptyStr(anchor.sourceRunId);
      if (sourceRunId !== null) {
        drafts = resolveSalonTurnSelectedDrafts(db, status, sourceRunId, vis);
      }
    }
  }

  if (!drafts || drafts.length === 0) return undefined;

  const runMetaById = loadRunMetadataBatch(
    db,
    status.caseId,
    drafts.map((d) => d.runId),
  );

  return drafts.map((draft): SelectedReport => {
    const meta = runMetaById.get(draft.runId);
    return {
      kind: draft.kind,
      memberId: draft.memberId,
      runId: draft.runId,
      postId: draft.postId,
      ...(draft.outcome ? { outcome: draft.outcome } : {}),
      ...(meta?.reportBytes !== undefined ? { reportBytes: meta.reportBytes } : {}),
      ...(meta?.executionSummary ? { executionSummary: meta.executionSummary } : {}),
    };
  });
}

/**
 * 权威结算选卷包装器（供 queryCaseStatusView 调用，绝不污染 case_list 复用的 queryCaseStatusRead）：
 * - 非运行态且命中有效锚点时返回非空 SelectedReport[]；
 * - 无有效选卷或历史缺关键 ID 时返回 undefined（省略键，绝不返回空数组 []）；
 * - 附加读取异常时捕获并返回 null，绝不破坏已确认结算态。
 */
export function resolveCaseSelectedReportsSafe(
  db: SqliteDatabaseLike,
  status: CaseStatusView,
  preloadedVis?: BlindVisibilityContext,
): readonly SelectedReport[] | null | undefined {
  if (status.state === 'running' || !status.exit) return undefined;
  try {
    return resolveCaseSelectedReportsInternal(db, status, preloadedVis);
  } catch {
    return null;
  }
}
