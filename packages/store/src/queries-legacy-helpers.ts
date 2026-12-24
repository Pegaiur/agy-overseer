// packages/store/src/queries-legacy-helpers.ts — 读边界历史样本归一化（样本 A/B/D）、Codex 单发误标剥离与全量答卷查询

import {
  isEphemeralRun,
  normalizeLegacySingleBinding,
  resolveCodexEphemeralPolicy,
  type CaseTemplate,
  type PostKind,
  type TurnStage,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import type { PostView } from './queries-types.ts';
import {
  buildBlindVisibilityContext,
  filterPostForViewer,
  type VisibilityViewer,
} from './visibility.ts';
import { resolveLatestCaseTurnStage } from './writes-resume-context.ts';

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

/** 推断历史无 ExitFact waiting Case 的阶段锚点。 */
export function inferLegacyWaitingStage(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  template: CaseTemplate,
  config: Readonly<Record<string, unknown>>,
  reason: string | null,
): TurnStage {
  if (typeof reason === 'string') {
    if (reason.startsWith('rework_')) return 'rework';
    if (reason.startsWith('review_')) return 'review';
    if (reason.startsWith('salon_blind')) return 'salon_blind';
    if (reason.startsWith('salon_')) return 'salon_turn';
  }
  return resolveLatestCaseTurnStage(db, caseId, segment, template, config).stage;
}

/**
 * 读边界归一化单个 Run 的 binding 与临时判定（样本 D）：
 * 仅 Codex 历史持久 single（策略实际持久且缺 binding.ephemeral）剥离历史误标 sessionMode:'ephemeral'。
 */
export function resolveRunBindingAndEphemeralOnRead(
  db: SqliteDatabaseLike,
  runRow: {
    readonly case_id: string;
    readonly adapter: string;
    readonly input_json: string;
    readonly binding_json: string;
  },
): {
  readonly binding: Record<string, unknown>;
  readonly isEphemeral: boolean;
} {
  const input = parseJsonObject(runRow.input_json);
  const rawBinding = parseJsonObject(runRow.binding_json);
  const caseRow = db
    .prepare(`SELECT template, config_json FROM cases WHERE id = ?`)
    .get(runRow.case_id) as { template: CaseTemplate; config_json: string } | undefined;

  if (!caseRow) {
    return {
      binding: rawBinding,
      isEphemeral: isEphemeralRun({ adapter: runRow.adapter, input, binding: rawBinding }),
    };
  }

  const caseConfig = parseJsonObject(caseRow.config_json);
  const tc =
    input['turnContext'] && typeof input['turnContext'] === 'object' && !Array.isArray(input['turnContext'])
      ? (input['turnContext'] as Record<string, unknown>)
      : undefined;

  const policy = resolveCodexEphemeralPolicy({
    adapter: runRow.adapter,
    template: caseRow.template,
    stage: typeof tc?.['stage'] === 'string' ? tc['stage'] : undefined,
    via: typeof tc?.['via'] === 'string' ? tc['via'] : undefined,
    runInput: {
      ephemeral: typeof input['ephemeral'] === 'boolean' ? input['ephemeral'] : undefined,
      threadId: typeof input['threadId'] === 'string' ? input['threadId'] : undefined,
      explicitReviewRetry: input['explicitReviewRetry'] === true,
    },
    caseConfig: {
      ephemeral: typeof caseConfig['ephemeral'] === 'boolean' ? caseConfig['ephemeral'] : undefined,
      threadId: typeof caseConfig['threadId'] === 'string' ? caseConfig['threadId'] : undefined,
      codexDefaultEphemeral:
        typeof caseConfig['codexDefaultEphemeral'] === 'boolean'
          ? caseConfig['codexDefaultEphemeral']
          : undefined,
      independentReview:
        typeof caseConfig['independentReview'] === 'boolean'
          ? caseConfig['independentReview']
          : undefined,
    },
  });

  const normalizedBinding = normalizeLegacySingleBinding(rawBinding, {
    template: caseRow.template,
    adapter: runRow.adapter,
    policyEphemeral: policy.ephemeral,
  });

  return {
    binding: normalizedBinding,
    isEphemeral: isEphemeralRun({ adapter: runRow.adapter, input, binding: normalizedBinding }),
  };
}

/** 定向查询同案全部 reply 帖（绕过默认 100 帖分页，供跨轮 delta 精确差集与已读统计）。 */
export function queryAllCaseRepliesRead(
  db: SqliteDatabaseLike,
  caseId: string,
  viewer: VisibilityViewer = 'external',
): readonly PostView[] {
  const vis = buildBlindVisibilityContext(db, caseId);
  const rows = db
    .prepare(`SELECT * FROM posts WHERE case_id = ? AND kind = 'reply' ORDER BY id ASC`)
    .all(caseId) as Array<Record<string, unknown>>;

  return rows.map((p) =>
    filterPostForViewer(
      {
        id: Number(p['id']),
        caseId: String(p['case_id']),
        segment: Number(p['segment']),
        kind: p['kind'] as PostKind,
        fromMember: (p['from_member'] as string | null) ?? null,
        toMembers:
          typeof p['to_members_json'] === 'string'
            ? parseJsonArray<string>(p['to_members_json'])
            : null,
        refPostId: p['ref_post_id'] !== null ? Number(p['ref_post_id']) : null,
        sourceRunId: (p['source_run_id'] as string | null) ?? null,
        requestId: (p['request_id'] as string | null) ?? null,
        payload: parseJsonObject(p['payload_json'] as string),
        receipt:
          typeof p['receipt_json'] === 'string' ? parseJsonObject(p['receipt_json']) : null,
        createdAt: String(p['created_at']),
      },
      vis,
      viewer,
    ),
  );
}
