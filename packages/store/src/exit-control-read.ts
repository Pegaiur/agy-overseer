// packages/store/src/exit-control-read.ts — 本段退出控制帖定位与历史退出事实读边界归一化（无环叶子模块）

import {
  normalizeLegacyProtocolReason,
  type ProtocolExitFact,
  type TurnStage,
} from '@ovsr/protocol';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';

export interface LatestExitControlFields {
  readonly rawProtocolExit: unknown;
  readonly rawLegacyExit: unknown;
}

/**
 * 核验单条评审回复是否无动作错误且显式 complete.approve（用于历史 review_completed 保守追认）：
 * - 拒绝 actionError、implicit:true、旧 verdict:'approve' 或非显式 complete+approve；
 * - 兼容 parsedAction / ovsrAction / payload.action / 顶层 action 四种历史结构。
 */
export function isReplyExplicitApprove(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as Record<string, unknown>;
  if (obj['actionError'] || obj['implicit'] === true) return false;
  const payload =
    obj['payload'] && typeof obj['payload'] === 'object' && !Array.isArray(obj['payload'])
      ? (obj['payload'] as Record<string, unknown>)
      : obj;
  if (payload['actionError'] || payload['implicit'] === true) return false;

  const pa = (obj['parsedAction'] ?? payload['parsedAction']) as Record<string, unknown> | undefined;
  if (pa && typeof pa === 'object') {
    if (pa['ok'] !== true || pa['implicit'] === true) return false;
    const act = pa['action'] as Record<string, unknown> | undefined;
    return act?.['action'] === 'complete' && act?.['outcome'] === 'approve';
  }
  const ovsr = (obj['ovsrAction'] ?? payload['ovsrAction']) as Record<string, unknown> | undefined;
  if (ovsr && typeof ovsr === 'object') {
    return (
      ovsr['valid'] !== false &&
      ovsr['implicit'] !== true &&
      ovsr['action'] === 'complete' &&
      ovsr['outcome'] === 'approve'
    );
  }
  const nestedAct = payload['action'];
  if (nestedAct && typeof nestedAct === 'object' && !Array.isArray(nestedAct)) {
    const na = nestedAct as Record<string, unknown>;
    return (
      na['implicit'] !== true &&
      na['actionError'] === undefined &&
      na['action'] === 'complete' &&
      na['outcome'] === 'approve'
    );
  }
  return obj['action'] === 'complete' && obj['outcome'] === 'approve';
}

/** 核验历史 review_completed 对应的同案当前 Q 非 ask_gather 广播是否非空且全员显式 complete.approve。 */
export function checkGatherAllExplicitlyApproved(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  broadcastPostId?: number,
  currentQ?: number,
): { readonly broadcastPostId?: number; readonly allApproved: boolean } {
  // 解析当前征询 Q：若 currentQ 命中本案真实 question 帖则直接锚定；否则锚定本段最新顶层征询 question 帖（兼容旧计数式 current_q）
  let expectedQ: number | undefined;
  if (typeof currentQ === 'number' && currentQ > 0) {
    const exactQ = db
      .prepare(`SELECT id FROM posts WHERE id = ? AND case_id = ? AND kind = 'question'`)
      .get(currentQ, caseId) as { id: number } | undefined;
    if (exactQ) {
      expectedQ = exactQ.id;
    }
  }
  if (expectedQ === undefined) {
    const latestQ = db
      .prepare(
        `SELECT id FROM posts
         WHERE case_id = ? AND segment = ? AND kind = 'question'
           AND COALESCE(json_extract(payload_json, '$.kind'), 'solicit') NOT IN ('ask', 'handover', 'ask_return')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(caseId, segment) as { id: number } | undefined;
    if (latestQ) {
      expectedQ = latestQ.id;
    }
  }

  const row = broadcastPostId
    ? (db
        .prepare(
          `SELECT id, ref_post_id, payload_json FROM posts
           WHERE id = ? AND case_id = ? AND kind = 'gather'`,
        )
        .get(broadcastPostId, caseId) as
        | { id: number; ref_post_id: number | null; payload_json: string }
        | undefined)
    : expectedQ !== undefined
      ? (db
          .prepare(
            `SELECT id, ref_post_id, payload_json FROM posts
             WHERE case_id = ? AND segment = ? AND kind = 'gather' AND ref_post_id = ?
               AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'
             ORDER BY id DESC LIMIT 1`,
          )
          .get(caseId, segment, expectedQ) as
          | { id: number; ref_post_id: number | null; payload_json: string }
          | undefined)
      : (db
          .prepare(
            `SELECT id, ref_post_id, payload_json FROM posts
             WHERE case_id = ? AND segment = ? AND kind = 'gather'
               AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'
             ORDER BY id DESC LIMIT 1`,
          )
          .get(caseId, segment) as
          | { id: number; ref_post_id: number | null; payload_json: string }
          | undefined);

  if (!row) return { allApproved: false };
  // 广播必须严格指向当前 Q，严禁借用同段旧 Q 的批准结果！
  if (expectedQ !== undefined && row.ref_post_id !== expectedQ) {
    return { allApproved: false };
  }
  const gp = parseJsonObject(row.payload_json);
  if (gp['kind'] === 'ask_gather') return { allApproved: false };

  // 严禁在 broadcast 缺失 replies 字段时回查散落 reply 凑数，缺失即视为未验证（review_unverified）
  if (!Array.isArray(gp['replies']) || gp['replies'].length === 0) {
    return { broadcastPostId: row.id, allApproved: false };
  }
  const replies: unknown[] = gp['replies'];

  return {
    broadcastPostId: row.id,
    allApproved: replies.every((r) => isReplyExplicitApprove(r)),
  };
}

/** 仅依据历史原因前缀映射阶段锚点，未命中时返回 null 交由调用方回落。 */
export function inferLegacyStageFromReason(reason: string | null): TurnStage | null {
  if (typeof reason === 'string') {
    if (reason.startsWith('rework_')) return 'rework';
    if (reason.startsWith('review_')) return 'review';
    if (reason.startsWith('salon_blind')) return 'salon_blind';
    if (reason.startsWith('salon_')) return 'salon_turn';
  }
  return null;
}

/** 严格限定本 segment 最近携带 exit / exitFact 的控制帖，严禁跨 segment 串台。 */
export function loadLatestSegmentExitControlFields(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
): LatestExitControlFields | null {
  const row = db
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

  if (!row) return null;
  const payload = parseJsonObject(row.payload_json);
  const receipt = parseJsonObject(row.receipt_json);
  return {
    rawProtocolExit: payload['exit'] ?? receipt['exit'],
    rawLegacyExit: payload['exitFact'] ?? receipt['exitFact'],
  };
}

/** 统一经 protocol 读边界归一化历史退出原因（并在 review_completed 时核验同案当前 Q 广播全员显式 approve）。 */
export function normalizeLegacyProtocolExitFactRead(
  db: SqliteDatabaseLike,
  params: {
    readonly caseId: string;
    readonly segment: number;
    readonly reason: string | null;
    readonly stage: TurnStage;
    readonly currentQ?: number;
    readonly deliveryPostId?: number;
    readonly solicitPostId?: number;
    readonly broadcastPostId?: number;
    readonly existingAnchor?: Partial<ProtocolExitFact['anchor']>;
    readonly fallbackCycle?: number;
  },
): ProtocolExitFact {
  const approveCheck =
    params.reason === 'review_completed'
      ? checkGatherAllExplicitlyApproved(
          db,
          params.caseId,
          params.segment,
          params.broadcastPostId,
          params.currentQ,
        )
      : { broadcastPostId: params.broadcastPostId, allApproved: false };

  const normalized = normalizeLegacyProtocolReason({
    reason: params.reason,
    stage: params.stage,
    allReviewersExplicitlyApproved: approveCheck.allApproved,
    deliveryPostId: params.existingAnchor?.deliveryPostId ?? params.deliveryPostId,
    solicitPostId: params.existingAnchor?.solicitPostId ?? params.solicitPostId,
    broadcastPostId: params.broadcastPostId ?? approveCheck.broadcastPostId,
  });

  return {
    class: normalized.class,
    reason: normalized.reason,
    anchor: {
      ...params.existingAnchor,
      ...normalized.anchor,
      ...(params.fallbackCycle !== undefined && params.existingAnchor?.cycle === undefined
        ? { cycle: params.fallbackCycle }
        : {}),
    },
  };
}
