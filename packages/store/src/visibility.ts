// packages/store/src/visibility.ts — Worker 盲审独立隔离上下文与外部轻提示投影（拆除外部敌手硬锁 · B1/B4）

import {
  isActiveRunStatus,
  type BlockingBlindProjection,
  type BlockingBlindStateKind,
  type PostKind,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { isDirectSolicitAttemptRunRow } from './gather-broadcast.ts';

export type VisibilityViewer = 'external' | 'internal_gather';

export const BLIND_HIDDEN_ACTIVITY_TEXT = '盲审进行中（齐卷广播前已屏蔽内容）' as const;
export const BLIND_VISIBILITY_REASON = 'blind_review_pending' as const;

interface RawPostVisibilityRow {
  readonly id: number;
  readonly kind: PostKind;
  readonly from_member: string | null;
  readonly to_members_json: string | null;
  readonly ref_post_id: number | null;
  readonly source_run_id: string | null;
  readonly payload_json: string;
}

interface RawRunVisibilityRow {
  readonly id: string;
  readonly trigger_post_id: number | null;
  readonly member_id: string;
  readonly status: string;
  readonly input_json: string;
}

export interface BlindVisibilityContext {
  readonly caseId: string;
  /** 全案所有尚未广播的独立盲审 Q 集合（含历史失败/已 superseded/已闭案），仅用于 Worker 侧隔离！ */
  readonly unpublishedSolicitIds: ReadonlySet<number>;
  /** 归属未广播盲审 Q 的全部帖子（传递闭包），仅用于 Worker 侧隔离！ */
  readonly hiddenPostIds: ReadonlySet<number>;
  /** 归属未广播盲审 Q 的全部运行（传递闭包），仅用于 Worker 侧隔离与跨案 sourceRunId 拦截！ */
  readonly hiddenRunIds: ReadonlySet<string>;
  /** 外部轻提示：closed 恒为 false；非 closed 仅 in_flight / ready_to_publish 为 true。 */
  readonly blindReviewPending: boolean;
  /** 当前活跃/未 superseded 盲 Q 进度态（closed 恒清零，新 Q 建立或广播后历史旧卷永不回潮）。 */
  readonly blockingBlind: BlockingBlindProjection;
}

export interface WorkerSourceEligibility {
  readonly eligible: boolean;
  readonly reason?: 'source_run_not_found' | 'source_blind_unpublished';
  readonly caseId?: string;
}

function isTopLevelSolicitPost(post: RawPostVisibilityRow, payload: Record<string, unknown>): boolean {
  const kind = post.kind as string;
  if (kind !== 'question' && kind !== 'solicit') return false;
  const subKind = payload['kind'];
  // 排除 ask / handover / ask_return 派生帖，仅顶层征询 Q 参与推进与替代判定
  if (subKind === 'ask' || subKind === 'handover' || subKind === 'ask_return') return false;
  return subKind === 'solicit' || payload['independentReview'] !== undefined;
}

function isBlindSolicitPost(post: RawPostVisibilityRow, payload: Record<string, unknown>): boolean {
  return isTopLevelSolicitPost(post, payload) && payload['independentReview'] === true;
}

function isPublishedGatherBroadcast(post: RawPostVisibilityRow, payload: Record<string, unknown>): boolean {
  const kind = post.kind as string;
  if (kind !== 'gather' && kind !== 'broadcast') return false;
  if (post.ref_post_id === null) return false;
  // ask_gather 绝不解封主盲审征询 Q
  return payload['kind'] !== 'ask_gather';
}

/**
 * 基于完整 Case（绝不依赖分页切片）构造三态分离的盲审上下文（B4）：
 * 1. unpublishedSolicitIds / hiddenPostIds / hiddenRunIds：全案所有未广播盲审集合（仅用于 Worker 隔离）；
 * 2. currentBlindQ 进度态：仅考量未被后续顶层征询 Q 替代的当前盲 Q（Q2 建立或广播后旧 Q1 永不回潮）；
 * 3. 外部轻提示投影：caseState === 'closed' 时恒清零；非 closed 时仅 in_flight/ready_to_publish 置 true。
 */
function computeBlindVisibilityContextFromRows(
  caseId: string,
  posts: readonly RawPostVisibilityRow[],
  runs: readonly RawRunVisibilityRow[],
  caseState?: string,
): BlindVisibilityContext {
  const postPayloads = new Map<number, Record<string, unknown>>();
  const publishedSolicits = new Set<number>();
  const blindSolicitRows: RawPostVisibilityRow[] = [];
  let latestTopLevelSolicitId = 0;

  for (const p of posts) {
    const payload = parseJsonObject(p.payload_json);
    postPayloads.set(p.id, payload);
    if (isPublishedGatherBroadcast(p, payload) && p.ref_post_id !== null) {
      publishedSolicits.add(p.ref_post_id);
    }
    if (isTopLevelSolicitPost(p, payload) && p.id > latestTopLevelSolicitId) {
      latestTopLevelSolicitId = p.id;
    }
  }

  const unpublishedSolicitIds = new Set<number>();
  for (const p of posts) {
    const payload = postPayloads.get(p.id)!;
    if (isBlindSolicitPost(p, payload) && !publishedSolicits.has(p.id)) {
      unpublishedSolicitIds.add(p.id);
      blindSolicitRows.push(p);
    }
  }

  const hiddenPostIds = new Set<number>();
  const hiddenRunIds = new Set<string>();

  if (unpublishedSolicitIds.size > 0) {
    // 1. 种子：未公开 Q 的直接回复、直接触发 Run
    for (const r of runs) {
      if (r.trigger_post_id !== null && unpublishedSolicitIds.has(r.trigger_post_id)) {
        hiddenRunIds.add(r.id);
      }
    }
    for (const p of posts) {
      const pKind = p.kind as string;
      if (p.ref_post_id !== null && unpublishedSolicitIds.has(p.ref_post_id) && pKind !== 'gather' && pKind !== 'broadcast') {
        hiddenPostIds.add(p.id);
        if (p.source_run_id) hiddenRunIds.add(p.source_run_id);
      }
    }

    // 2. 传递闭包：ask / handover / parentRunId / 子回复 / ask_return / 隐藏 Run 产出帖
    const runInputs = new Map<string, Record<string, unknown>>();
    for (const r of runs) {
      runInputs.set(r.id, parseJsonObject(r.input_json));
    }

    let changed = true;
    while (changed) {
      changed = false;

      for (const r of runs) {
        if (hiddenRunIds.has(r.id)) continue;
        const inp = runInputs.get(r.id)!;
        const parentRunId = typeof inp['parentRunId'] === 'string' ? inp['parentRunId'] : null;
        const tc = inp['turnContext'] as Record<string, unknown> | undefined;
        const tcOriginRunId = typeof tc?.['originRunId'] === 'string' ? tc['originRunId'] : null;
        const tcSolicitPostId = typeof tc?.['solicitPostId'] === 'number' ? tc['solicitPostId'] : null;
        const triggerHidden = r.trigger_post_id !== null && hiddenPostIds.has(r.trigger_post_id);
        const parentHidden = parentRunId !== null && hiddenRunIds.has(parentRunId);
        const originHidden = tcOriginRunId !== null && hiddenRunIds.has(tcOriginRunId);
        const solicitHidden = tcSolicitPostId !== null && unpublishedSolicitIds.has(tcSolicitPostId);
        if (triggerHidden || parentHidden || originHidden || solicitHidden) {
          hiddenRunIds.add(r.id);
          changed = true;
        }
      }

      for (const p of posts) {
        if (hiddenPostIds.has(p.id) || unpublishedSolicitIds.has(p.id)) continue;
        const payload = postPayloads.get(p.id)!;
        const parentRunId = typeof payload['parentRunId'] === 'string' ? payload['parentRunId'] : null;
        const returnFromAsk =
          typeof payload['returnFromAsk'] === 'number' && Number.isSafeInteger(payload['returnFromAsk'])
            ? payload['returnFromAsk']
            : null;
        const tc = payload['turnContext'] as Record<string, unknown> | undefined;
        const tcOriginRunId = typeof tc?.['originRunId'] === 'string' ? tc['originRunId'] : null;
        const tcSolicitPostId = typeof tc?.['solicitPostId'] === 'number' ? tc['solicitPostId'] : null;
        const sourceHidden = p.source_run_id !== null && hiddenRunIds.has(p.source_run_id);
        const refHidden = p.ref_post_id !== null && hiddenPostIds.has(p.ref_post_id);
        const parentHidden = parentRunId !== null && hiddenRunIds.has(parentRunId);
        const returnFromAskHidden = returnFromAsk !== null && hiddenPostIds.has(returnFromAsk);
        const originHidden = tcOriginRunId !== null && hiddenRunIds.has(tcOriginRunId);
        const pKind = p.kind as string;
        const solicitHidden =
          pKind !== 'gather' &&
          pKind !== 'broadcast' &&
          tcSolicitPostId !== null &&
          unpublishedSolicitIds.has(tcSolicitPostId);

        if (sourceHidden || refHidden || parentHidden || returnFromAskHidden || originHidden || solicitHidden) {
          hiddenPostIds.add(p.id);
          changed = true;
          if (p.source_run_id && !hiddenRunIds.has(p.source_run_id)) {
            hiddenRunIds.add(p.source_run_id);
          }
        }
      }
    }
  }

  // closed Case 外部轻提示恒清零（unpublishedSolicitIds/hiddenRunIds/hiddenPostIds 仍完整保留供 Worker 跨案隔离！）
  if (caseState === 'closed') {
    return {
      caseId,
      unpublishedSolicitIds,
      hiddenPostIds,
      hiddenRunIds,
      blindReviewPending: false,
      blockingBlind: { blocked: false, state: null, solicitPostId: null },
    };
  }

  const blockingBlind = findBlockingBlindSolicit(
    blindSolicitRows,
    latestTopLevelSolicitId,
    posts,
    runs,
  );

  return {
    caseId,
    unpublishedSolicitIds,
    hiddenPostIds,
    hiddenRunIds,
    blindReviewPending: blockingBlind.blocked,
    blockingBlind,
  };
}

/** 单案盲审可见性上下文（强制要求传入既有 caseState，严禁隐式触发逐案 SELECT state FROM cases）。 */
export function buildBlindVisibilityContext(
  db: SqliteDatabaseLike,
  caseId: string,
  caseState: string,
): BlindVisibilityContext {
  const posts = db
    .prepare(
      `SELECT id, kind, from_member, to_members_json, ref_post_id, source_run_id, payload_json
       FROM posts WHERE case_id = ? ORDER BY id ASC`,
    )
    .all(caseId) as RawPostVisibilityRow[];

  const runs = db
    .prepare(
      `SELECT id, trigger_post_id, member_id, status, input_json
       FROM runs WHERE case_id = ? ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId) as RawRunVisibilityRow[];

  return computeBlindVisibilityContextFromRows(caseId, posts, runs, caseState);
}

/**
 * 页级批量盲审可见性上下文构造：
 * 传入 caseStatesById 时零额外 SQL，恒仅执行 2 条 SQL（批量 posts + 批量 runs）。
 */
export function buildBlindVisibilityContextBatch(
  db: SqliteDatabaseLike,
  caseIds: readonly string[],
  caseStatesById?: ReadonlyMap<string, string>,
): Map<string, BlindVisibilityContext> {
  const uniqueIds = [...new Set(caseIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const result = new Map<string, BlindVisibilityContext>();
  if (uniqueIds.length === 0) return result;

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const postRows = db
    .prepare(
      `SELECT case_id, id, kind, from_member, to_members_json, ref_post_id, source_run_id, payload_json
       FROM posts WHERE case_id IN (${placeholders}) ORDER BY id ASC`,
    )
    .all(...uniqueIds) as Array<RawPostVisibilityRow & { readonly case_id: string }>;

  const runRows = db
    .prepare(
      `SELECT case_id, id, trigger_post_id, member_id, status, input_json
       FROM runs WHERE case_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
    )
    .all(...uniqueIds) as Array<RawRunVisibilityRow & { readonly case_id: string }>;

  const postsByCase = new Map<string, RawPostVisibilityRow[]>();
  for (const row of postRows) {
    let list = postsByCase.get(row.case_id);
    if (!list) {
      list = [];
      postsByCase.set(row.case_id, list);
    }
    list.push(row);
  }

  const runsByCase = new Map<string, RawRunVisibilityRow[]>();
  for (const row of runRows) {
    let list = runsByCase.get(row.case_id);
    if (!list) {
      list = [];
      runsByCase.set(row.case_id, list);
    }
    list.push(row);
  }

  const missingStateIds = caseStatesById
    ? uniqueIds.filter((id) => !caseStatesById.has(id))
    : uniqueIds;
  const loadedStates = new Map<string, string>();
  if (missingStateIds.length > 0) {
    const stPh = missingStateIds.map(() => '?').join(', ');
    const stRows = db
      .prepare(`SELECT id, state FROM cases WHERE id IN (${stPh})`)
      .all(...missingStateIds) as Array<{ id: string; state: string }>;
    for (const sr of stRows) loadedStates.set(sr.id, sr.state);
  }

  for (const cid of uniqueIds) {
    const st = caseStatesById?.get(cid) ?? loadedStates.get(cid);
    result.set(
      cid,
      computeBlindVisibilityContextFromRows(
        cid,
        postsByCase.get(cid) ?? [],
        runsByCase.get(cid) ?? [],
        st,
      ),
    );
  }

  return result;
}

/**
 * 独立计算当前未 superseded 盲 Q 进度态（in_flight / ready_to_publish / failed_incomplete / null）：
 * - 一旦存在更高 id 的顶层征询 Q（如 Q2 已建立或广播），历史旧卷 Q1 绝不回潮成为 failed_incomplete；
 * - in_flight 跨全段检查直接尝试（排除轮内子 Run 与 ask_reply）。
 */
function findBlockingBlindSolicit(
  unpublishedSolicits: readonly RawPostVisibilityRow[],
  latestTopLevelSolicitId: number,
  posts: readonly RawPostVisibilityRow[],
  runs: readonly RawRunVisibilityRow[],
): BlockingBlindProjection {
  if (unpublishedSolicits.length === 0) {
    return { blocked: false, state: null, solicitPostId: null };
  }

  let currentFailed: BlockingBlindProjection | null = null;
  let lastBlocking: BlockingBlindProjection | null = null;

  for (const solicit of unpublishedSolicits) {
    const qId = solicit.id;
    const isSuperseded = latestTopLevelSolicitId > 0 && qId < latestTopLevelSolicitId;
    const hasActive = runs.some(
      (r) => isActiveRunStatus(r.status) && isDirectSolicitAttemptRunRow(r, qId),
    );
    if (hasActive) {
      lastBlocking = { blocked: true, state: 'in_flight', solicitPostId: qId };
      continue;
    }

    // 已被后续顶层征询 Q 替代的历史未广播盲 Q 永不回潮
    if (isSuperseded) {
      continue;
    }

    const requiredMembers = parseJsonArray<string>(solicit.to_members_json).filter(
      (m): m is string => typeof m === 'string' && m.length > 0,
    );
    const directReplies = posts.filter(
      (p) => p.kind === 'reply' && p.ref_post_id === qId && typeof p.from_member === 'string',
    );
    const repliedMembers = new Set(directReplies.map((p) => p.from_member!));
    const allReplied =
      requiredMembers.length > 0 && requiredMembers.every((memberId) => repliedMembers.has(memberId));

    const state: BlockingBlindStateKind = allReplied ? 'ready_to_publish' : 'failed_incomplete';
    if (state === 'ready_to_publish') {
      lastBlocking = { blocked: true, state: 'ready_to_publish', solicitPostId: qId };
    } else {
      currentFailed = { blocked: false, state: 'failed_incomplete', solicitPostId: qId };
    }
  }

  if (lastBlocking) return lastBlocking;
  if (currentFailed) return currentFailed;
  return { blocked: false, state: null, solicitPostId: null };
}

/**
 * 单源 Worker 来源资格判定（B1）：
 * 依据来源 Run 所属 Case 的未广播盲审征询与 gather 广播事实判定，拒绝将未广播盲卷报告喂给其他 Worker（含跨案 sourceRunId）。
 */
export function checkRunEligibleForWorkerSource(
  db: SqliteDatabaseLike,
  runId: string,
): WorkerSourceEligibility {
  const row = db
    .prepare(
      `SELECT r.id, r.case_id, c.state AS case_state
       FROM runs r
       JOIN cases c ON c.id = r.case_id
       WHERE r.id = ?`,
    )
    .get(runId) as { id: string; case_id: string; case_state: string } | undefined;
  if (!row) {
    return { eligible: false, reason: 'source_run_not_found' };
  }
  const vis = buildBlindVisibilityContext(db, row.case_id, row.case_state);
  if (vis.hiddenRunIds.has(row.id)) {
    return { eligible: false, reason: 'source_blind_unpublished', caseId: row.case_id };
  }
  return { eligible: true, caseId: row.case_id };
}

/** 单源 Worker 帖子可见性判定（基于未广播盲审集合与传递闭包）。 */
export function isPostVisibleToWorker(
  ctx: BlindVisibilityContext,
  postId: number,
): boolean {
  return !ctx.hiddenPostIds.has(postId) && !ctx.unpublishedSolicitIds.has(postId);
}

const SENSITIVE_SESSION_KEYS: ReadonlySet<string> = new Set([
  'sessionKey',
  'memoryKey',
  'explicitMemoryKey',
  'threadId',
  'sessionId',
  'resumeSessionId',
]);

/** 剥离成员投影中的敏感会话/线程/记忆关联键（外部视角统一调用，保留 seatKind / workerInstanceId）。 */
export function sanitizeMemberForExternal(
  member: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(member)) {
    if (SENSITIVE_SESSION_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/** 剥离外部 Case 详情 config 中的敏感会话/线程/记忆关联键（与成员脱敏共用唯一白名单）。 */
export function sanitizeCaseConfigForExternal(
  config: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (SENSITIVE_SESSION_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/** 剥离控制帖外部投影中的内部 canonicalIntent、敏感会话键及嵌套 intent 会话字段。 */
export function sanitizeControlPayloadForExternal(
  payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'canonicalIntent' || SENSITIVE_SESSION_KEYS.has(k)) continue;
    if (k === 'intent' && v && typeof v === 'object' && !Array.isArray(v)) {
      const intentObj = v as Record<string, unknown>;
      const cleanIntent: Record<string, unknown> = {};
      for (const [ik, iv] of Object.entries(intentObj)) {
        if (SENSITIVE_SESSION_KEYS.has(ik)) continue;
        if (ik === 'members' && Array.isArray(iv)) {
          cleanIntent[ik] = iv.map((m) =>
            m && typeof m === 'object' && !Array.isArray(m)
              ? sanitizeMemberForExternal(m as Record<string, unknown>)
              : m,
          );
        } else {
          cleanIntent[ik] = iv;
        }
      }
      out[k] = cleanIntent;
      continue;
    }
    out[k] = v;
  }
  return out;
}
