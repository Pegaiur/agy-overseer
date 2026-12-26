// packages/store/src/gather-broadcast.ts — 单源直接尝试判定、按原名册去重取最新答卷与事务内统一广播构造（B2/B5）

import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  isActiveRunStatus,
  type ProtocolExitFact,
  type TurnStage,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';

export interface ReplyCandidateLike {
  readonly id: number;
  readonly memberId: string;
  readonly sourceRunId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface SelectedGatherBroadcast {
  readonly solicitPostId: number;
  readonly deliveryPostId?: number;
  readonly stage: TurnStage;
  readonly cycle?: number;
  readonly round?: number;
  readonly independentReview: boolean;
  readonly requiredMembers: readonly string[];
  readonly selectedReplies: readonly ReplyCandidateLike[];
  readonly replyPostIds: readonly number[];
  readonly repliedMembers: readonly string[];
  readonly missingMembers: readonly string[];
  readonly incomplete: boolean;
  readonly payload: Record<string, unknown>;
}

/** 判定某个 Run 是否属于征询帖的直接尝试（兼容 UNIQUE(trigger_post_id, member_id) 下重跑置 NULL 但 turnContext.solicitPostId 指向原 Q，排除轮内子 Run 与 ask_reply，不限 segment）。 */
export function isDirectSolicitAttemptRunRow(run: {
  readonly trigger_post_id: number | null;
  readonly input_json: string;
}, solicitPostId?: number): boolean {
  const inp = parseJsonObject(run.input_json);
  if (inp['inlinePeerAsk'] === true) return false;
  const tc = inp['turnContext'] as Record<string, unknown> | undefined;
  if (tc?.['via'] === 'ask_reply') return false;
  if (solicitPostId !== undefined) {
    const tcSolicit = typeof tc?.['solicitPostId'] === 'number' ? tc['solicitPostId'] : null;
    return run.trigger_post_id === solicitPostId || tcSolicit === solicitPostId;
  }
  return true;
}

/** 跨全段检查同一 solicitPostId 是否仍存在直接在途尝试（不限 segment，含重跑复用原 Q 的 Run，严格防提前齐卷竞态）。 */
export function hasActiveDirectRunForSolicit(
  db: SqliteDatabaseLike,
  caseId: string,
  solicitPostId: number,
  excludeRunId?: string,
): boolean {
  const rows = db
    .prepare(
      `SELECT id, trigger_post_id, status, input_json
       FROM runs
       WHERE case_id = ?
         AND (trigger_post_id = ? OR json_extract(input_json, '$.turnContext.solicitPostId') = ?)
         AND status IN ('starting', 'running', 'stopping')
         ${excludeRunId ? 'AND id != ?' : ''}`,
    )
    .all(
      ...(excludeRunId
        ? [caseId, solicitPostId, solicitPostId, excludeRunId]
        : [caseId, solicitPostId, solicitPostId]),
    ) as Array<{
    id: string;
    trigger_post_id: number | null;
    status: string;
    input_json: string;
  }>;
  return rows.some((r) => isActiveRunStatus(r.status) && isDirectSolicitAttemptRunRow(r, solicitPostId));
}

/** 构造统一 gather 广播载荷（同源产出 replyPostIds / replies / incomplete / missingMembers）。 */
export function buildGatherBroadcastPayload(params: {
  readonly solicitPostId: number;
  readonly deliveryPostId?: number;
  readonly independentReview: boolean;
  readonly selectedReplies: readonly ReplyCandidateLike[];
  readonly missingMembers: readonly string[];
}): Record<string, unknown> {
  const replyPostIds = params.selectedReplies.map((r) => r.id);
  const incomplete = params.missingMembers.length > 0;
  return {
    kind: 'gather',
    solicitPostId: params.solicitPostId,
    ...(params.deliveryPostId !== undefined ? { deliveryPostId: params.deliveryPostId } : {}),
    independentReview: params.independentReview,
    replyPostIds,
    replies: params.selectedReplies.map((r) => ({
      postId: r.id,
      memberId: r.memberId,
      runId: r.sourceRunId,
      payload: r.payload,
    })),
    ...(incomplete ? { incomplete: true, missingMembers: [...params.missingMembers] } : {}),
  };
}

/**
 * 按原名册去重取每席 id 最大的最新有效回复（保留普通 consult handover 原席位归属）。
 * 若名册为空则退回按 reply 出现顺序每席取最新。
 */
export function selectLatestRepliesForSolicit(params: {
  readonly requiredMembers: readonly string[];
  readonly directReplies: readonly ReplyCandidateLike[];
  readonly handoverReplies?: readonly ReplyCandidateLike[];
}): {
  readonly requiredMembers: readonly string[];
  readonly selectedReplies: readonly ReplyCandidateLike[];
  readonly replyPostIds: readonly number[];
  readonly repliedMembers: readonly string[];
  readonly missingMembers: readonly string[];
  readonly incomplete: boolean;
} {
  const dedupRequired: string[] = [];
  const requiredSeen = new Set<string>();
  for (const m of params.requiredMembers) {
    if (typeof m !== 'string' || m.length === 0 || requiredSeen.has(m)) continue;
    requiredSeen.add(m);
    dedupRequired.push(m);
  }

  const latestBySeat = new Map<string, ReplyCandidateLike>();
  const register = (item: ReplyCandidateLike): void => {
    if (!item.memberId) return;
    const prev = latestBySeat.get(item.memberId);
    if (!prev || item.id > prev.id) {
      latestBySeat.set(item.memberId, item);
    }
  };
  for (const r of params.directReplies) register(r);
  if (params.handoverReplies) {
    for (const r of params.handoverReplies) register(r);
  }

  const selectedReplies: ReplyCandidateLike[] = [];
  const repliedMembers: string[] = [];
  const missingMembers: string[] = [];

  if (dedupRequired.length > 0) {
    for (const seat of dedupRequired) {
      const picked = latestBySeat.get(seat);
      if (picked) {
        selectedReplies.push(picked);
        repliedMembers.push(seat);
      } else {
        missingMembers.push(seat);
      }
    }
  } else {
    for (const [seat, picked] of latestBySeat.entries()) {
      selectedReplies.push(picked);
      repliedMembers.push(seat);
    }
  }

  return {
    requiredMembers: dedupRequired,
    selectedReplies,
    replyPostIds: selectedReplies.map((r) => r.id),
    repliedMembers,
    missingMembers,
    incomplete: missingMembers.length > 0,
  };
}

function normalizeSolicitStage(raw: unknown): TurnStage {
  if (raw === 'salon_blind' || raw === 'consult' || raw === 'review') return raw;
  return 'review';
}

/** 从账本加载征询帖及其直接/交接回复，产出单源广播载荷与缺卷元信息。 */
export function loadAndBuildGatherBroadcastForSolicit(
  db: SqliteDatabaseLike,
  caseId: string,
  solicitPostId: number,
): SelectedGatherBroadcast | null {
  const solicitRow = db
    .prepare(`SELECT id, to_members_json, payload_json FROM posts WHERE id = ? AND case_id = ?`)
    .get(solicitPostId, caseId) as
    | { id: number; to_members_json: string | null; payload_json: string }
    | undefined;
  if (!solicitRow) return null;

  const sp = parseJsonObject(solicitRow.payload_json);
  const stage = normalizeSolicitStage(sp['stage']);
  const independentReview = sp['independentReview'] === true;
  const deliveryPostId =
    typeof sp['deliveryPostId'] === 'number' && Number.isSafeInteger(sp['deliveryPostId']) && sp['deliveryPostId'] >= 1
      ? sp['deliveryPostId']
      : undefined;
  const cycle =
    typeof sp['cycle'] === 'number' && Number.isSafeInteger(sp['cycle']) && sp['cycle'] >= 0
      ? sp['cycle']
      : undefined;
  const round =
    typeof sp['round'] === 'number' && Number.isSafeInteger(sp['round']) && sp['round'] >= 1
      ? sp['round']
      : undefined;
  const rawRequired = parseJsonArray<string>(solicitRow.to_members_json).filter(
    (m): m is string => typeof m === 'string' && m.length > 0,
  );

  const directRows = db
    .prepare(
      `SELECT id, from_member, source_run_id, payload_json FROM posts
       WHERE case_id = ? AND kind = 'reply' AND ref_post_id = ? ORDER BY id ASC`,
    )
    .all(caseId, solicitPostId) as Array<{
    id: number;
    from_member: string | null;
    source_run_id: string | null;
    payload_json: string;
  }>;
  const directReplies: ReplyCandidateLike[] = directRows
    .filter((r) => typeof r.from_member === 'string' && r.from_member.length > 0)
    .map((r) => ({
      id: r.id,
      memberId: r.from_member!,
      sourceRunId: r.source_run_id,
      payload: parseJsonObject(r.payload_json),
    }));

  // 普通 consult handover 保留原席位 ho.from_member 归属
  const handoverReplies: ReplyCandidateLike[] = [];
  if (stage === 'consult') {
    const hoPosts = db
      .prepare(
        `SELECT id, from_member FROM posts
         WHERE case_id = ? AND kind = 'question'
           AND json_extract(payload_json, '$.kind') = 'handover'
           AND json_extract(payload_json, '$.originSolicitPostId') = ?
         ORDER BY id ASC`,
      )
      .all(caseId, solicitPostId) as Array<{ id: number; from_member: string | null }>;
    for (const ho of hoPosts) {
      if (!ho.from_member) continue;
      const hRep = db
        .prepare(
          `SELECT id, source_run_id, payload_json FROM posts
           WHERE case_id = ? AND kind = 'reply' AND ref_post_id = ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(caseId, ho.id) as
        | { id: number; source_run_id: string | null; payload_json: string }
        | undefined;
      if (hRep) {
        handoverReplies.push({
          id: hRep.id,
          memberId: ho.from_member,
          sourceRunId: hRep.source_run_id,
          payload: parseJsonObject(hRep.payload_json),
        });
      }
    }
  }

  const selection = selectLatestRepliesForSolicit({
    requiredMembers: rawRequired,
    directReplies,
    handoverReplies,
  });

  const payload = buildGatherBroadcastPayload({
    solicitPostId,
    deliveryPostId,
    independentReview,
    selectedReplies: selection.selectedReplies,
    missingMembers: selection.missingMembers,
  });

  return {
    solicitPostId,
    ...(deliveryPostId !== undefined ? { deliveryPostId } : {}),
    stage,
    ...(cycle !== undefined ? { cycle } : {}),
    ...(round !== undefined ? { round } : {}),
    independentReview,
    requiredMembers: selection.requiredMembers,
    selectedReplies: selection.selectedReplies,
    replyPostIds: selection.replyPostIds,
    repliedMembers: selection.repliedMembers,
    missingMembers: selection.missingMembers,
    incomplete: selection.incomplete,
    payload,
  };
}

/**
 * 事务内唯一公开广播执行器（由 resumeCaseTx(next:'publish') 与 publishBroadcastAndReserveTx 共同复用）：
 * - 显式复核该 solicitPostId 零活跃直接 Run（不限 segment），防提前公开；
 * - 按原名册每席取最新有效回复；0 份有效回复拒收 STALE_CONTROL/blind_review_empty；
 * - 原子写入 gather 广播帖（缺卷时含 incomplete:true, missingMembers）并将 Case 推至 waiting/needs_ruling/published。
 */
export function publishBlindSolicitInTx(
  db: SqliteDatabaseLike,
  params: {
    readonly caseId: string;
    readonly segment: number;
    readonly revision: number;
    readonly solicitPostId: number;
    readonly now: string;
  },
): {
  readonly broadcastPostId: number;
  readonly replyPostIds: readonly number[];
  readonly repliedMembers: readonly string[];
  readonly missingMembers: readonly string[];
  readonly incomplete: boolean;
  readonly deliveryPostId?: number;
  readonly stage: TurnStage;
  readonly cycle?: number;
  readonly round?: number;
  readonly exitFact: ProtocolExitFact;
  readonly nextRevision: number;
} {
  const { caseId, segment, revision, solicitPostId, now } = params;

  if (hasActiveDirectRunForSolicit(db, caseId, solicitPostId)) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审仍有直接在途尝试，禁止公开广播。', {
      reason: 'blind_review_pending',
      details: { solicitPostId },
    });
  }

  const broadcast = loadAndBuildGatherBroadcastForSolicit(db, caseId, solicitPostId);
  if (!broadcast) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到征询帖：${solicitPostId}`);
  }
  if (broadcast.replyPostIds.length === 0) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审征询尚无有效回复，禁止公开广播。', {
      reason: 'blind_review_empty',
      details: { solicitPostId },
    });
  }

  const gatherRes = db
    .prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'gather', NULL, ?, ?, NULL, NULL, ?, NULL, ?)`,
    )
    .run(
      caseId,
      segment,
      JSON.stringify(broadcast.requiredMembers),
      solicitPostId,
      JSON.stringify(broadcast.payload),
      now,
    );
  const broadcastPostId = Number(gatherRes.lastInsertRowid);
  const nextRevision = revision + 1;
  const exitFact = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'published',
    anchor: {
      stage: broadcast.stage,
      ...(broadcast.cycle !== undefined ? { cycle: broadcast.cycle } : {}),
      ...(broadcast.deliveryPostId !== undefined ? { deliveryPostId: broadcast.deliveryPostId } : {}),
      solicitPostId,
      broadcastPostId,
    },
  });

  db.prepare(`UPDATE cases SET state = 'waiting', reason = 'published', revision = ?, updated_at = ? WHERE id = ?`)
    .run(nextRevision, now, caseId);

  return {
    broadcastPostId,
    replyPostIds: broadcast.replyPostIds,
    repliedMembers: broadcast.repliedMembers,
    missingMembers: broadcast.missingMembers,
    incomplete: broadcast.incomplete,
    ...(broadcast.deliveryPostId !== undefined ? { deliveryPostId: broadcast.deliveryPostId } : {}),
    stage: broadcast.stage,
    ...(broadcast.cycle !== undefined ? { cycle: broadcast.cycle } : {}),
    ...(broadcast.round !== undefined ? { round: broadcast.round } : {}),
    exitFact,
    nextRevision,
  };
}
