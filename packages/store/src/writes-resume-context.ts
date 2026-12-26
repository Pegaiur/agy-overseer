// packages/store/src/writes-resume-context.ts — resumeCaseTx 完整恢复上下文装配（有效交付、真实评审 Q 广播、Salon 席位、ask_reply 与待返航 hold）

import {
  isActiveRunStatus,
  parseProtocolExitFact,
  type CaseTemplate,
  type CompiledCasePlan,
  type IncompleteBlindSolicitHint,
  type LastRunResumeHint,
  type PendingReturnHoldHint,
  type ProtocolExitFact,
  type ResolvedResumePlan,
  type RunAccess,
  type SalonResumeHint,
  type TurnStage,
  type TurnVia,
  type ValidGatherBroadcastRef,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { isEffectiveDeliveryPayload } from './legacy-payloads.ts';
import {
  inferLegacyStageFromReason,
  loadLatestSegmentExitControlFields,
  normalizeLegacyProtocolExitFactRead,
} from './exit-control-read.ts';
import { parseReturnHolds } from './return-holds.ts';
import { loadAndBuildGatherBroadcastForSolicit } from './gather-broadcast.ts';
import type { BlindVisibilityContext } from './visibility.ts';

export interface ResumeRunRow {
  readonly id: string;
  readonly trigger_post_id: number | null;
  readonly member_id: string;
  readonly access: RunAccess;
  readonly purpose: string;
  readonly input_json: string;
  readonly status: string;
}

/** 读取本段已确认的 resume 控制帖计划（兼容 v5 `$.plan` 与 v4.3.0 `$.resumePlan`，用于 0 孤儿崩溃于恢复间隙时防越段回溯上段写 Run）。 */
export function loadSegmentConfirmedResumePlan(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
): ResolvedResumePlan | null {
  const row = db
    .prepare(
      `SELECT payload_json FROM posts
       WHERE case_id = ? AND segment = ? AND kind = 'control'
         AND json_extract(payload_json, '$.action') = 'resume'
         AND (
           json_extract(payload_json, '$.plan') IS NOT NULL
           OR json_extract(payload_json, '$.resumePlan') IS NOT NULL
         )
       ORDER BY id DESC LIMIT 1`,
    )
    .get(caseId, segment) as { payload_json: string } | undefined;
  if (!row) return null;
  const p = parseJsonObject(row.payload_json);
  const candidate =
    p['plan'] && typeof p['plan'] === 'object' && !Array.isArray(p['plan'])
      ? p['plan']
      : p['resumePlan'];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const obj = candidate as Record<string, unknown>;
  if (typeof obj['stage'] !== 'string' || typeof obj['kind'] !== 'string') return null;
  if (!Array.isArray(obj['targetMembers'])) {
    return { ...obj, targetMembers: [] } as unknown as ResolvedResumePlan;
  }
  return candidate as ResolvedResumePlan;
}

/** 还原 Case 当前真实业务阶段与逻辑周期：优先本段非 ask_reply Run，其次本段已确认 resume 计划（防 0 孤儿间隙崩溃越段升写权），最后历史 Run 或模板默认。 */
export function resolveLatestCaseTurnStage(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  template: CaseTemplate,
  config: Readonly<Record<string, unknown>>,
): { readonly stage: TurnStage; readonly cycle?: number } {
  const segRuns = db
    .prepare(
      `SELECT purpose, input_json FROM runs
       WHERE case_id = ? AND segment = ?
       ORDER BY created_at DESC, id DESC`,
    )
    .all(caseId, segment) as Array<{ purpose: string; input_json: string }>;

  if (segRuns.length === 0) {
    const confirmed = loadSegmentConfirmedResumePlan(db, caseId, segment);
    if (confirmed) {
      return {
        stage: confirmed.stage,
        ...(confirmed.cycle !== undefined ? { cycle: confirmed.cycle } : {}),
      };
    }
  }

  const allRuns =
    segRuns.length > 0
      ? segRuns
      : (db
          .prepare(`SELECT purpose, input_json FROM runs WHERE case_id = ? ORDER BY created_at DESC, id DESC`)
          .all(caseId) as Array<{ purpose: string; input_json: string }>);

  for (const r of allRuns) {
    const inp = parseJsonObject(r.input_json);
    const tc = inp['turnContext'] as Record<string, unknown> | undefined;
    if (tc?.['via'] === 'ask_reply') continue;
    if (typeof tc?.['stage'] === 'string') {
      const cycle =
        typeof tc['cycle'] === 'number' && Number.isSafeInteger(tc['cycle']) && tc['cycle'] >= 0
          ? tc['cycle']
          : undefined;
      return { stage: tc['stage'] as TurnStage, ...(cycle !== undefined ? { cycle } : {}) };
    }
    if (template === 'review_loop') {
      return { stage: r.purpose === 'review' ? 'review' : r.purpose === 'rework' ? 'rework' : 'implement' };
    }
  }

  if (template === 'review_loop') return { stage: 'implement', cycle: 0 };
  if (template === 'consult') return { stage: 'consult' };
  if (template === 'salon') {
    return { stage: config['startMode'] === 'sequential' ? 'salon_turn' : 'salon_blind' };
  }
  return { stage: 'single' };
}

export function loadLatestSegmentExitFact(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  caseReason: string | null,
  template: CaseTemplate,
  config: Readonly<Record<string, unknown>> = {},
): ProtocolExitFact | null {
  const exitFields = loadLatestSegmentExitControlFields(db, caseId, segment);
  const inferred = resolveLatestCaseTurnStage(db, caseId, segment, template, config);
  const caseAnchors = db
    .prepare(`SELECT current_v, current_q FROM cases WHERE id = ?`)
    .get(caseId) as { current_v: number; current_q: number } | undefined;
  const deliveryPostId = caseAnchors && caseAnchors.current_v > 0 ? caseAnchors.current_v : undefined;
  const solicitPostId = caseAnchors && caseAnchors.current_q > 0 ? caseAnchors.current_q : undefined;

  const normalizeLegacyIfNeeded = (
    rawReason: string,
    stage: TurnStage,
    existingBroadcastPostId?: number,
    existingAnchor?: Partial<ProtocolExitFact['anchor']>,
  ): ProtocolExitFact =>
    normalizeLegacyProtocolExitFactRead(db, {
      caseId,
      segment,
      reason: rawReason,
      stage,
      currentQ: solicitPostId,
      deliveryPostId,
      solicitPostId,
      broadcastPostId: existingBroadcastPostId,
      existingAnchor,
      fallbackCycle: inferred.cycle,
    });

  if (exitFields) {
    const parsed = parseProtocolExitFact(exitFields.rawProtocolExit);
    if (parsed) {
      if (parsed.reason === 'review_completed' || parsed.reason === 'rework_completed') {
        return normalizeLegacyIfNeeded(
          parsed.reason,
          parsed.anchor.stage,
          parsed.anchor.broadcastPostId,
          parsed.anchor,
        );
      }
      return parsed;
    }
    const w1 = exitFields.rawLegacyExit as Record<string, unknown> | undefined;
    if (w1 && typeof w1 === 'object' && !Array.isArray(w1) && typeof w1['reason'] === 'string') {
      const anchorBase: Partial<ProtocolExitFact['anchor']> = {
        stage: inferred.stage,
        ...(inferred.cycle !== undefined ? { cycle: inferred.cycle } : {}),
        ...(typeof w1['triggerRunId'] === 'string' ? { sourceRunId: w1['triggerRunId'] } : {}),
      };
      if (w1['reason'] === 'review_completed' || w1['reason'] === 'rework_completed') {
        return normalizeLegacyIfNeeded(w1['reason'], inferred.stage, undefined, anchorBase);
      }
      return {
        class: (w1['exitClass'] as ProtocolExitFact['class']) ?? 'needs_ruling',
        reason: w1['reason'],
        anchor: {
          stage: inferred.stage,
          ...(inferred.cycle !== undefined ? { cycle: inferred.cycle } : {}),
          ...(typeof w1['triggerRunId'] === 'string' ? { sourceRunId: w1['triggerRunId'] } : {}),
        },
      };
    }
  }
  if (!caseReason) return null;
  return normalizeLegacyIfNeeded(
    caseReason,
    inferLegacyStageFromReason(caseReason) ?? inferred.stage,
  );
}

/**
 * 精确解析当前有效交付 V：
 * - 优先按 cases.current_v 匹配同案可见、有效的 delivery 帖（排除 effective===false 与盲审隐藏帖）；
 * - 仅当历史库 current_v 为计数而非 Post ID 时，安全回退至同案最新可见、有效 completed delivery 帖。
 */
export function loadEffectiveDeliveryForCase(
  db: SqliteDatabaseLike,
  caseId: string,
  currentV: number,
  vis: BlindVisibilityContext,
): { readonly postId: number; readonly producerId?: string } | null {
  if (currentV <= 0) return null;

  const byId = db
    .prepare(`SELECT id, from_member, payload_json FROM posts WHERE id = ? AND case_id = ? AND kind = 'delivery'`)
    .get(currentV, caseId) as { id: number; from_member: string | null; payload_json: string } | undefined;
  if (byId && !vis.hiddenPostIds.has(byId.id)) {
    const p = parseJsonObject(byId.payload_json);
    if (isEffectiveDeliveryPayload(p)) {
      return { postId: byId.id, ...(byId.from_member ? { producerId: byId.from_member } : {}) };
    }
  }

  // 历史库兼容：current_v 为递增计数而非 Post ID 时，仅取同案最新可见且有效 completed 交付
  const rows = db
    .prepare(
      `SELECT p.id, p.from_member, p.payload_json, r.status AS run_status
       FROM posts p
       LEFT JOIN runs r ON r.id = p.source_run_id
       WHERE p.case_id = ? AND p.kind = 'delivery'
       ORDER BY p.id DESC`,
    )
    .all(caseId) as Array<{ id: number; from_member: string | null; payload_json: string; run_status: string | null }>;

  for (const r of rows) {
    if (vis.hiddenPostIds.has(r.id)) continue;
    const p = parseJsonObject(r.payload_json);
    if (!isEffectiveDeliveryPayload(p)) continue;
    if (r.run_status !== null && r.run_status !== 'completed') continue;
    return { postId: r.id, ...(r.from_member ? { producerId: r.from_member } : {}) };
  }
  return null;
}

/** 严格查找绑定同案、同当前有效交付 V 的真实评审征询 Q（kind='question'）与 gather 广播（排除 ask_gather 与伪造 ref）。 */
export function findValidReviewGatherForDelivery(
  db: SqliteDatabaseLike,
  caseId: string,
  deliveryPostId: number | null,
): ValidGatherBroadcastRef | null {
  if (!deliveryPostId) return null;
  const gathers = db
    .prepare(
      `SELECT id, ref_post_id, payload_json FROM posts
       WHERE case_id = ? AND kind = 'gather' AND ref_post_id IS NOT NULL
       ORDER BY id DESC`,
    )
    .all(caseId) as Array<{ id: number; ref_post_id: number; payload_json: string }>;

  for (const g of gathers) {
    const gp = parseJsonObject(g.payload_json);
    if (gp['kind'] === 'ask_gather') continue;
    const solicitId = g.ref_post_id;
    // 必须校验 ref_post_id 指向真实同案评审征询帖（kind='question' 且非 ask/handover/ask_return）
    const sol = db
      .prepare(`SELECT id, kind, payload_json FROM posts WHERE id = ? AND case_id = ?`)
      .get(solicitId, caseId) as { id: number; kind: string; payload_json: string } | undefined;
    if (!sol || sol.kind !== 'question') continue;
    const sp = parseJsonObject(sol.payload_json);
    if (sp['kind'] === 'ask' || sp['kind'] === 'handover' || sp['kind'] === 'ask_return') continue;

    const solDelivery = typeof sp['deliveryPostId'] === 'number' ? sp['deliveryPostId'] : null;
    const gDelivery = typeof gp['deliveryPostId'] === 'number' ? gp['deliveryPostId'] : null;
    if (solDelivery !== null && solDelivery !== deliveryPostId) continue;
    if (gDelivery !== null && gDelivery !== deliveryPostId) continue;
    if (solDelivery === deliveryPostId || gDelivery === deliveryPostId) {
      return { solicitPostId: solicitId, broadcastPostId: g.id, deliveryPostId, kind: 'gather' };
    }
  }
  return null;
}

/** 装配上次同版本失败盲审征询的原名册（用于 next=review 缺省目标优先复用原失败名册）。 */
export function loadLastFailedReviewMembers(
  db: SqliteDatabaseLike,
  caseId: string,
  deliveryPostId: number | null,
  vis: BlindVisibilityContext,
): readonly string[] | undefined {
  if (vis.blockingBlind.state !== 'failed_incomplete' || !vis.blockingBlind.solicitPostId) {
    return undefined;
  }
  const sol = db
    .prepare(`SELECT to_members_json, payload_json FROM posts WHERE id = ? AND case_id = ?`)
    .get(vis.blockingBlind.solicitPostId, caseId) as
    | { to_members_json: string | null; payload_json: string }
    | undefined;
  if (!sol) return undefined;
  const sp = parseJsonObject(sol.payload_json);
  if (deliveryPostId !== null && typeof sp['deliveryPostId'] === 'number' && sp['deliveryPostId'] !== deliveryPostId) {
    return undefined;
  }
  const list = parseJsonArray<string>(sol.to_members_json).filter((m) => typeof m === 'string' && m.length > 0);
  return list.length > 0 ? list : undefined;
}

/**
 * 严格绑定当前实际 Q、当前退出阶段/锚点与有效交付 V 装配原 Q 补缺卷上下文（B3/B4/P1-2）：
 * 仅当 vis.blockingBlind 处于未 superseded 的 failed_incomplete、绑定 current_q、
 * 退出锚点未离开盲审阶段且未指向其他已广播锚点，且 deliveryPostId 与当前 V 兼容时返回。
 */
export function loadIncompleteBlindSolicit(
  db: SqliteDatabaseLike,
  caseId: string,
  vis: BlindVisibilityContext,
  exitFact: ProtocolExitFact | null,
  lastDelivery: { readonly postId: number; readonly producerId?: string } | null,
  currentQ: number,
  solicitFlags?: {
    readonly solicitPostId?: number;
    readonly currentSolicitBlind?: boolean;
    readonly currentSolicitPublished?: boolean;
  },
): IncompleteBlindSolicitHint | null {
  const bb = vis.blockingBlind;
  if (bb.state !== 'failed_incomplete' || bb.solicitPostId === null) return null;
  const targetQ = bb.solicitPostId;

  // 若 current_q 已前进或指向其他征询，绝不回潮旧卷
  if (currentQ > 0 && currentQ !== targetQ) {
    return null;
  }
  // 若退出锚点已进入非盲审阶段（如 rework / implement / salon_turn）或指向已广播锚点/其他 Q，严禁误用旧 Q
  if (exitFact) {
    const anchorStage = exitFact.anchor.stage;
    if (
      anchorStage !== undefined &&
      anchorStage !== 'consult' &&
      anchorStage !== 'review' &&
      anchorStage !== 'salon_blind'
    ) {
      return null;
    }
    if (exitFact.anchor.broadcastPostId !== undefined) {
      return null;
    }
    if (exitFact.anchor.solicitPostId !== undefined && exitFact.anchor.solicitPostId !== targetQ) {
      return null;
    }
  }
  if (solicitFlags?.currentSolicitPublished === true || solicitFlags?.currentSolicitBlind === false) {
    return null;
  }

  const broadcast = loadAndBuildGatherBroadcastForSolicit(db, caseId, targetQ);
  if (!broadcast || !broadcast.independentReview) return null;
  if (
    broadcast.deliveryPostId !== undefined &&
    lastDelivery !== null &&
    broadcast.deliveryPostId !== lastDelivery.postId
  ) {
    return null;
  }

  return {
    solicitPostId: targetQ,
    stage: broadcast.stage,
    requiredMembers: broadcast.requiredMembers,
    repliedMembers: broadcast.repliedMembers,
    missingMembers: broadcast.missingMembers,
    ...(broadcast.deliveryPostId !== undefined ? { deliveryPostId: broadcast.deliveryPostId } : {}),
    ...(broadcast.cycle !== undefined ? { cycle: broadcast.cycle } : {}),
    ...(broadcast.round !== undefined ? { round: broadcast.round } : {}),
    hasValidReply: broadcast.replyPostIds.length > 0,
  };
}

/**
 * 按当前实际征询帖解析盲审与公开标记（禁止仅用静态 config.independentReview 猜测，支持开放/盲审动态切换）。
 */
export function resolveCurrentSolicitFlags(
  db: SqliteDatabaseLike,
  caseId: string,
  currentQ: number,
  exitFact: ProtocolExitFact | null,
): {
  readonly solicitPostId?: number;
  readonly currentSolicitBlind?: boolean;
  readonly currentSolicitPublished?: boolean;
} {
  let solicitPostId = exitFact?.anchor.solicitPostId;
  if (!solicitPostId && exitFact?.anchor.broadcastPostId) {
    const bc = db
      .prepare(
        `SELECT ref_post_id FROM posts WHERE id = ? AND case_id = ? AND kind = 'gather'
           AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'`,
      )
      .get(exitFact.anchor.broadcastPostId, caseId) as { ref_post_id: number | null } | undefined;
    if (bc?.ref_post_id && bc.ref_post_id >= 1) solicitPostId = bc.ref_post_id;
  }
  // 无显式 solicitPostId/broadcastPostId 时先核验触发本轮的 sourceRunId：若其触发帖为非盲续谈（如 resume_turn note），绝不回退旧盲审 currentQ
  if (!solicitPostId && exitFact?.anchor.sourceRunId) {
    const srcRun = db
      .prepare(`SELECT trigger_post_id, input_json FROM runs WHERE id = ? AND case_id = ?`)
      .get(exitFact.anchor.sourceRunId, caseId) as
      | { trigger_post_id: number | null; input_json: string }
      | undefined;
    if (srcRun) {
      const srcInput = parseJsonObject(srcRun.input_json);
      if (srcRun.trigger_post_id) {
        const trig = db
          .prepare(`SELECT id, kind, payload_json FROM posts WHERE id = ? AND case_id = ?`)
          .get(srcRun.trigger_post_id, caseId) as
          | { id: number; kind: string; payload_json: string }
          | undefined;
        if (trig) {
          const tp = parseJsonObject(trig.payload_json);
          if (
            (trig.kind === 'question' || trig.kind === 'solicit') &&
            tp['kind'] !== 'ask' &&
            tp['kind'] !== 'handover' &&
            tp['kind'] !== 'ask_return'
          ) {
            solicitPostId = trig.id;
          } else if (trig.kind === 'note' || tp['kind'] === 'resume_turn') {
            return { currentSolicitBlind: false, currentSolicitPublished: true };
          }
        }
      } else if (srcInput['resumeKind'] === 'continue' || srcInput['resumeKind'] === 'answer_human') {
        return { currentSolicitBlind: false, currentSolicitPublished: true };
      }
    }
  }
  if (!solicitPostId && currentQ > 0) solicitPostId = currentQ;
  if (!solicitPostId) return {};

  const solRow = db
    .prepare(`SELECT id, kind, payload_json FROM posts WHERE id = ? AND case_id = ?`)
    .get(solicitPostId, caseId) as { id: number; kind: string; payload_json: string } | undefined;
  if (!solRow || (solRow.kind !== 'question' && solRow.kind !== 'solicit')) return {};
  const sp = parseJsonObject(solRow.payload_json);
  const subKind = sp['kind'];
  if (subKind === 'ask' || subKind === 'handover' || subKind === 'ask_return') return {};

  const isBlind = sp['independentReview'] === true;
  const hasBroadcast = Boolean(
    db
      .prepare(
        `SELECT id FROM posts
         WHERE case_id = ? AND kind IN ('gather', 'broadcast') AND ref_post_id = ?
           AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'
         LIMIT 1`,
      )
      .get(caseId, solRow.id),
  );
  return {
    solicitPostId: solRow.id,
    currentSolicitBlind: isBlind,
    currentSolicitPublished: hasBroadcast,
  };
}

/** 装配 Salon 恢复上下文（公开轮次、最大公开轮次、席位游标、未完成席/待返航席/回滚席、盲写后新轮与未公开盲轮阻断）。 */
export function buildSalonResumeHint(
  db: SqliteDatabaseLike,
  caseId: string,
  currentQ: number,
  plan: CompiledCasePlan,
  allRuns: readonly ResumeRunRow[],
  exitFact: ProtocolExitFact | null,
  vis: BlindVisibilityContext,
  pendingReturnHold?: PendingReturnHoldHint | null,
): SalonResumeHint | null {
  if (plan.template !== 'salon') return null;

  let currentRound = plan.startMode === 'blind_parallel' ? 2 : 1;
  let maxSalonTurnRound: number | undefined;
  let lastMemberId: string | undefined;
  let lastSeatIndex: number | undefined;
  let incompleteMemberId: string | undefined;
  let latestSalonTurnRunId: string | undefined;
  let latestSalonTurnTriggerPostId = 0;
  let sawPublicTurn = false;

  for (const r of allRuns) {
    const inp = parseJsonObject(r.input_json);
    const tc = inp['turnContext'] as Record<string, unknown> | undefined;
    if (tc?.['stage'] !== 'salon_turn') continue;
    if (tc['via'] === 'ask_reply') continue;
    sawPublicTurn = true;
    const round = typeof tc['round'] === 'number' && tc['round'] >= 1 ? tc['round'] : currentRound;
    if (round >= currentRound) currentRound = round;
    if (maxSalonTurnRound === undefined || round > maxSalonTurnRound) {
      maxSalonTurnRound = round;
    }
    lastMemberId = r.member_id;
    latestSalonTurnRunId = r.id;
    if (typeof r.trigger_post_id === 'number' && r.trigger_post_id > latestSalonTurnTriggerPostId) {
      latestSalonTurnTriggerPostId = r.trigger_post_id;
    }
    const explicitSeat = tc['seatIndex'];
    if (
      typeof explicitSeat === 'number' &&
      Number.isSafeInteger(explicitSeat) &&
      explicitSeat >= 0 &&
      explicitSeat < plan.participants.length
    ) {
      lastSeatIndex = explicitSeat;
    } else {
      const partIdx = plan.participants.indexOf(r.member_id);
      if (partIdx >= 0) {
        lastSeatIndex = partIdx;
      }
    }
    incompleteMemberId = r.status === 'completed' ? undefined : r.member_id;
  }

  // 检测已公开的 salon_blind 广播是否尚未被后续 salon_turn 消费（用于圆桌中段盲写齐卷后切入新公开轮次）
  let pendingBlindBroadcastPostId: number | null = null;
  const gatherRows = db
    .prepare(
      `SELECT g.id AS gather_id, g.ref_post_id, q.payload_json AS q_payload
       FROM posts g
       JOIN posts q ON q.id = g.ref_post_id AND q.case_id = g.case_id
       WHERE g.case_id = ? AND g.kind = 'gather'
         AND COALESCE(json_extract(g.payload_json, '$.kind'), 'gather') != 'ask_gather'
       ORDER BY g.id DESC LIMIT 5`,
    )
    .all(caseId) as Array<{ gather_id: number; ref_post_id: number; q_payload: string }>;
  for (const g of gatherRows) {
    const qp = parseJsonObject(g.q_payload);
    if (qp['independentReview'] === true || qp['stage'] === 'salon_blind') {
      if (!sawPublicTurn || g.gather_id > latestSalonTurnTriggerPostId) {
        pendingBlindBroadcastPostId = g.gather_id;
      }
      break;
    }
  }

  // 1. 存在兼容本公开轮且未被后续公开席推进覆盖的待返航 hold -> 优先恢复该待返航席
  if (
    !incompleteMemberId &&
    pendingBlindBroadcastPostId === null &&
    pendingReturnHold &&
    pendingReturnHold.stage === 'salon_turn' &&
    (pendingReturnHold.round === undefined || pendingReturnHold.round === currentRound) &&
    (!sawPublicTurn || pendingReturnHold.askPostId >= latestSalonTurnTriggerPostId || pendingReturnHold.askerMemberId === lastMemberId)
  ) {
    incompleteMemberId = pendingReturnHold.askerMemberId;
  }

  // 2. 仅直连失败/回滚（peer_ask_incomplete、return_hold_insufficient 或 savepoint_rollback 的 ask_peer/handover）回溯原提问席；
  // 严防旧段/过期 ask_peer 迟答或退款回滚已推进的新公开席位
  if (!incompleteMemberId && pendingBlindBroadcastPostId === null && sawPublicTurn && exitFact) {
    const srcRun = exitFact.anchor.sourceRunId
      ? allRuns.find((r) => r.id === exitFact.anchor.sourceRunId)
      : undefined;
    const srcTc = srcRun
      ? (parseJsonObject(srcRun.input_json)['turnContext'] as Record<string, unknown> | undefined)
      : undefined;
    const latestSpRow = db
      .prepare(
        `SELECT payload_json FROM posts
         WHERE case_id = ? AND segment = (SELECT segment FROM cases WHERE id = ?)
           AND kind = 'control' AND json_extract(payload_json, '$.source') = 'savepoint_rollback'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(caseId, caseId) as { payload_json: string } | undefined;
    const spReserveKind = latestSpRow
      ? (parseJsonObject(latestSpRow.payload_json)['reserveKind'] as string | undefined)
      : undefined;
    const isPeerActionRollback =
      spReserveKind === 'ask_peer' || spReserveKind === 'handover';

    const latestRun = allRuns[allRuns.length - 1];
    const latestRunTc = latestRun
      ? (parseJsonObject(latestRun.input_json)['turnContext'] as Record<string, unknown> | undefined)
      : undefined;
    const failedAskReplyRun =
      (srcRun && srcTc?.['via'] === 'ask_reply' ? srcRun : undefined) ??
      (latestRun && latestRunTc?.['via'] === 'ask_reply' && latestRun.status !== 'completed'
        ? latestRun
        : undefined);

    if (
      failedAskReplyRun?.trigger_post_id ||
      exitFact.reason === 'peer_ask_incomplete' ||
      exitFact.reason === 'return_hold_insufficient' ||
      isPeerActionRollback
    ) {
      if (failedAskReplyRun?.trigger_post_id) {
        const askRow = db
          .prepare(`SELECT id, from_member, source_run_id FROM posts WHERE id = ? AND case_id = ?`)
          .get(failedAskReplyRun.trigger_post_id, caseId) as
          | { id: number; from_member: string | null; source_run_id: string | null }
          | undefined;
        const belongsToCurrentSeat =
          askRow != null &&
          (askRow.source_run_id === latestSalonTurnRunId ||
            askRow.id >= latestSalonTurnTriggerPostId ||
            askRow.from_member === lastMemberId);
        if (belongsToCurrentSeat && askRow.from_member && plan.participants.includes(askRow.from_member)) {
          incompleteMemberId = askRow.from_member;
        }
      } else if (srcRun && srcTc?.['stage'] === 'salon_turn' && plan.participants.includes(srcRun.member_id)) {
        if (!latestSalonTurnRunId || srcRun.id === latestSalonTurnRunId) {
          incompleteMemberId = srcRun.member_id;
        }
      } else if (exitFact.reason === 'peer_ask_incomplete') {
        const latestAsk = db
          .prepare(
            `SELECT id, from_member, source_run_id FROM posts
             WHERE case_id = ? AND kind = 'question' AND json_extract(payload_json, '$.kind') = 'ask'
             ORDER BY id DESC LIMIT 1`,
          )
          .get(caseId) as { id: number; from_member: string | null; source_run_id: string | null } | undefined;
        const belongsToCurrentSeat =
          latestAsk != null &&
          (latestAsk.source_run_id === latestSalonTurnRunId ||
            latestAsk.id >= latestSalonTurnTriggerPostId ||
            latestAsk.from_member === lastMemberId);
        if (belongsToCurrentSeat && latestAsk.from_member && plan.participants.includes(latestAsk.from_member)) {
          incompleteMemberId = latestAsk.from_member;
        }
      }
    }
  }

  const isActionErrorRetry =
    sawPublicTurn &&
    pendingBlindBroadcastPostId === null &&
    (exitFact?.reason === 'invalid_action' || exitFact?.reason === 'action_parse_incomplete');

  // 区分当前盲轮 currentQ 与历史失败遗卷：无论初始 blind_parallel 还是中段 salon_blind，当前盲轮 Q 未广播（含 failed_incomplete）时绝不直接切入公开轮
  const currentBlindUnpublished = currentQ > 0 && vis.unpublishedSolicitIds.has(currentQ);

  return {
    currentRound,
    ...(maxSalonTurnRound !== undefined ? { maxSalonTurnRound } : {}),
    ...(lastMemberId ? { lastMemberId } : {}),
    ...(lastSeatIndex !== undefined ? { lastSeatIndex } : {}),
    ...(incompleteMemberId ? { incompleteMemberId } : {}),
    isActionErrorRetry,
    blindPendingUnpublished: vis.blockingBlind.blocked || currentBlindUnpublished,
    ...(pendingBlindBroadcastPostId !== null ? { pendingBlindBroadcastPostId } : {}),
  };
}

/** 装配最后运行提示（剔除轮内子 Run 防止污染主席权限与目标，含 ask_reply 原提问者与原访问权限回溯）。 */
export function buildLastRunResumeHint(
  db: SqliteDatabaseLike,
  allRuns: readonly ResumeRunRow[],
  exitFact: ProtocolExitFact | null,
): LastRunResumeHint | null {
  const nonInlineRuns = allRuns.filter((r) => parseJsonObject(r.input_json)['inlinePeerAsk'] !== true);
  const pool = nonInlineRuns.length > 0 ? nonInlineRuns : allRuns;
  const anchorSrc =
    exitFact?.anchor.sourceRunId
      ? nonInlineRuns.find((r) => r.id === exitFact.anchor.sourceRunId)
      : undefined;
  const last =
    exitFact?.reason === 'ask_human' && anchorSrc
      ? anchorSrc
      : pool[pool.length - 1];
  if (!last) return null;
  const inp = parseJsonObject(last.input_json);
  const tc = inp['turnContext'] as Record<string, unknown> | undefined;
  const via = typeof tc?.['via'] === 'string' ? (tc['via'] as TurnVia) : undefined;

  let originMemberId = typeof inp['originMemberId'] === 'string' ? inp['originMemberId'] : undefined;
  let originAccess =
    inp['originAccess'] === 'read' || inp['originAccess'] === 'write'
      ? (inp['originAccess'] as RunAccess)
      : undefined;

  if (via === 'ask_reply' && (!originMemberId || !originAccess) && last.trigger_post_id) {
    const askPost = db
      .prepare(`SELECT from_member, source_run_id, payload_json FROM posts WHERE id = ?`)
      .get(last.trigger_post_id) as
      | { from_member: string | null; source_run_id: string | null; payload_json: string }
      | undefined;
    if (askPost) {
      if (!originMemberId && askPost.from_member) originMemberId = askPost.from_member;
      const ap = parseJsonObject(askPost.payload_json);
      if (!originAccess && (ap['originAccess'] === 'read' || ap['originAccess'] === 'write')) {
        originAccess = ap['originAccess'] as RunAccess;
      }
      if (!originAccess && askPost.source_run_id) {
        const srcRun = allRuns.find((r) => r.id === askPost.source_run_id);
        if (srcRun) originAccess = srcRun.access;
      }
    }
  }

  return {
    runId: last.id,
    memberId: last.member_id,
    access: last.access,
    stage: (typeof tc?.['stage'] === 'string' ? tc['stage'] : exitFact?.anchor.stage ?? 'single') as TurnStage,
    ...(via ? { via } : {}),
    ...(typeof tc?.['cycle'] === 'number' ? { cycle: tc['cycle'] } : {}),
    ...(typeof tc?.['round'] === 'number' ? { round: tc['round'] } : {}),
    ...(originMemberId ? { originMemberId } : {}),
    ...(originAccess ? { originAccess } : {}),
  };
}

/**
 * 检查 return_holds_json 中的待返航额度：
 * - 仅当对应 askPostId 已存在齐卷 ask_gather 广播时才视为可消费的 consumableHold；
 * - 无 ask_gather 广播且无活跃子 Run 的过期未齐卷 hold 列入 expiredUncollectedAskPostIds，在 resume 时退还预算并清除。
 */
export function inspectPendingReturnHolds(
  db: SqliteDatabaseLike,
  caseId: string,
  returnHoldsJson: string,
  allRuns: readonly ResumeRunRow[],
  fallbackStage: TurnStage,
): {
  readonly consumableHold: PendingReturnHoldHint | null;
  readonly expiredUncollectedAskPostIds: readonly number[];
  readonly gatheredAskPostIds: readonly number[];
} {
  const holds = parseReturnHolds(returnHoldsJson);
  const askIds = Object.keys(holds)
    .map((k) => Number(k))
    .filter((id) => Number.isSafeInteger(id) && id >= 1)
    .sort((a, b) => b - a);

  let consumableHold: PendingReturnHoldHint | null = null;
  const expiredUncollectedAskPostIds: number[] = [];
  const gatheredAskPostIds: number[] = [];

  for (const askPostId of askIds) {
    const hasAskGather = Boolean(
      db
        .prepare(
          `SELECT id FROM posts
           WHERE case_id = ? AND kind = 'gather' AND ref_post_id = ?
             AND json_extract(payload_json, '$.kind') = 'ask_gather'
           LIMIT 1`,
        )
        .get(caseId, askPostId),
    );

    if (!hasAskGather) {
      const childRuns = allRuns.filter((r) => r.trigger_post_id === askPostId);
      const anyActive = childRuns.some((r) => isActiveRunStatus(r.status));
      if (!anyActive) {
        expiredUncollectedAskPostIds.push(askPostId);
      }
      continue;
    }

    gatheredAskPostIds.push(askPostId);
    if (consumableHold) continue;
    const askPost = db
      .prepare(`SELECT from_member, source_run_id, payload_json FROM posts WHERE id = ? AND case_id = ?`)
      .get(askPostId, caseId) as
      | { from_member: string | null; source_run_id: string | null; payload_json: string }
      | undefined;
    if (!askPost || !askPost.from_member) continue;
    const ap = parseJsonObject(askPost.payload_json);
    const srcRun = askPost.source_run_id ? allRuns.find((r) => r.id === askPost.source_run_id) : undefined;
    const srcTc = srcRun ? (parseJsonObject(srcRun.input_json)['turnContext'] as Record<string, unknown> | undefined) : undefined;
    const access: RunAccess =
      ap['originAccess'] === 'write' || ap['originAccess'] === 'read'
        ? (ap['originAccess'] as RunAccess)
        : (srcRun?.access ?? 'read');
    const stage: TurnStage =
      typeof ap['stage'] === 'string'
        ? (ap['stage'] as TurnStage)
        : typeof srcTc?.['stage'] === 'string'
          ? (srcTc['stage'] as TurnStage)
          : fallbackStage;
    const cycle = typeof ap['cycle'] === 'number' ? ap['cycle'] : typeof srcTc?.['cycle'] === 'number' ? srcTc['cycle'] : undefined;
    const round = typeof ap['round'] === 'number' ? ap['round'] : typeof srcTc?.['round'] === 'number' ? srcTc['round'] : undefined;

    consumableHold = {
      askPostId,
      askerMemberId: askPost.from_member,
      access,
      stage,
      ...(cycle !== undefined ? { cycle } : {}),
      ...(round !== undefined ? { round } : {}),
    };
  }

  return { consumableHold, expiredUncollectedAskPostIds, gatheredAskPostIds };
}
