// packages/store/src/visibility.ts — 单一盲审可见性过滤器与阻塞三态计算（完整 Case 构造，全出口零泄漏）

import {
  isActiveRunStatus,
  type BlockingBlindProjection,
  type BlockingBlindStateKind,
  type PostKind,
  type StopEvidence,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';

export type VisibilityViewer = 'external' | 'internal_gather';

export const BLIND_HIDDEN_ACTIVITY_TEXT = '盲审进行中（齐卷广播前已屏蔽内容）' as const;
export const BLIND_VISIBILITY_REASON = 'blind_review_pending' as const;

const ALLOWED_HIDDEN_POST_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'independentReview',
  'status',
  'progress',
  'memberId',
  'completed',
  'activityText',
]);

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
  readonly unpublishedSolicitIds: ReadonlySet<number>;
  readonly hiddenPostIds: ReadonlySet<number>;
  readonly hiddenRunIds: ReadonlySet<string>;
  readonly blindReviewPending: boolean;
  readonly blockingBlind: BlockingBlindProjection;
}

export interface BlockedArtifactProjection {
  readonly blocked: true;
  readonly content: null;
  readonly offset: null;
  readonly nextOffset: null;
  readonly totalBytes: null;
  readonly hasMore: false;
  readonly hidden: true;
  readonly blindPending: true;
  readonly reason: 'blind_review_pending';
}

function isSolicitPost(post: RawPostVisibilityRow, payload: Record<string, unknown>): boolean {
  const kind = post.kind as string;
  if (kind !== 'question' && kind !== 'solicit') return false;
  if (payload['independentReview'] !== true) return false;
  const subKind = payload['kind'];
  // 排除 ask / handover / ask_return 派生帖，仅顶层独立征询 Q 形成盲审根
  return subKind !== 'ask' && subKind !== 'handover' && subKind !== 'ask_return';
}

function isPublishedGatherBroadcast(post: RawPostVisibilityRow, payload: Record<string, unknown>): boolean {
  const kind = post.kind as string;
  if (kind !== 'gather' && kind !== 'broadcast') return false;
  if (post.ref_post_id === null) return false;
  // ask_gather 绝不解封主盲审征询 Q
  return payload['kind'] !== 'ask_gather';
}

/**
 * 基于完整 Case（绝不依赖分页切片）构造单一盲审可见性上下文：
 * - 未公开集合 = independentReview===true 的征询 Q - 已有同 Case gather 广播（ref_post_id=Q）的征询；
 * - 传递隐藏：Q 的回复、直接触发 Run、ask/handover、payload.parentRunId / input.parentRunId、子回复、ask_return 及其 Run、隐藏 Run 产出的 delivery；
 * - 拆分 blindReviewPending（含失败旧卷）与 findBlockingBlindSolicit 三态（in_flight / ready_to_publish / failed_incomplete / null）；
 * - 失败旧卷持续封存但不禁言后续顾问；新 Q 的广播绝不解封旧 Q。
 */
function computeBlindVisibilityContextFromRows(
  caseId: string,
  posts: readonly RawPostVisibilityRow[],
  runs: readonly RawRunVisibilityRow[],
): BlindVisibilityContext {
  const postPayloads = new Map<number, Record<string, unknown>>();
  const publishedSolicits = new Set<number>();
  const blindSolicitRows: RawPostVisibilityRow[] = [];

  for (const p of posts) {
    const payload = parseJsonObject(p.payload_json);
    postPayloads.set(p.id, payload);
    if (isPublishedGatherBroadcast(p, payload) && p.ref_post_id !== null) {
      publishedSolicits.add(p.ref_post_id);
    }
  }

  const unpublishedSolicitIds = new Set<number>();
  for (const p of posts) {
    const payload = postPayloads.get(p.id)!;
    if (isSolicitPost(p, payload) && !publishedSolicits.has(p.id)) {
      unpublishedSolicitIds.add(p.id);
      blindSolicitRows.push(p);
    }
  }

  const hiddenPostIds = new Set<number>();
  const hiddenRunIds = new Set<string>();

  if (unpublishedSolicitIds.size > 0) {
    // 1. 种子：未公开 Q 的直接回复、直接触发 Run、指向 Q 的 ask/handover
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

    // 2. 传递闭包：ask / handover / parentRunId / 子回复 / ask_return / 隐藏 Run 的 delivery 与触发子 Run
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
        if (hiddenPostIds.has(p.id)) continue;
        if (unpublishedSolicitIds.has(p.id)) continue;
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

  const blockingBlind = findBlockingBlindSolicit(blindSolicitRows, posts, runs);

  return {
    caseId,
    unpublishedSolicitIds,
    hiddenPostIds,
    hiddenRunIds,
    blindReviewPending: unpublishedSolicitIds.size > 0,
    blockingBlind,
  };
}

/** 单案盲审可见性上下文（完整 Case 构造，绝不依赖分页切片）。 */
export function buildBlindVisibilityContext(
  db: SqliteDatabaseLike,
  caseId: string,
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

  return computeBlindVisibilityContextFromRows(caseId, posts, runs);
}

/**
 * 页级批量盲审可见性上下文构造：
 * 无论页内有多少个不同 Case ID，恒仅执行 2 条 SQL（批量 posts + 批量 runs）并在内存按 case_id 分组计算，彻底消除逐案 N+1 查询。
 */
export function buildBlindVisibilityContextBatch(
  db: SqliteDatabaseLike,
  caseIds: readonly string[],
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

  for (const cid of uniqueIds) {
    result.set(
      cid,
      computeBlindVisibilityContextFromRows(
        cid,
        postsByCase.get(cid) ?? [],
        runsByCase.get(cid) ?? [],
      ),
    );
  }

  return result;
}

/**
 * 独立计算阻断三态（in_flight / ready_to_publish / failed_incomplete / null）：
 * 扫描遇失败卷继续寻找阻断项，仅当无其他阻断时才返回最后一个失败卷。
 */
function findBlockingBlindSolicit(
  unpublishedSolicits: readonly RawPostVisibilityRow[],
  posts: readonly RawPostVisibilityRow[],
  runs: readonly RawRunVisibilityRow[],
): BlockingBlindProjection {
  if (unpublishedSolicits.length === 0) {
    return { blocked: false, state: null, solicitPostId: null };
  }

  let lastFailed: BlockingBlindProjection | null = null;
  let lastBlocking: BlockingBlindProjection | null = null;

  for (const solicit of unpublishedSolicits) {
    const qId = solicit.id;
    const directRuns = runs.filter((r) => r.trigger_post_id === qId);
    const hasActive = directRuns.some((r) => isActiveRunStatus(r.status));
    if (hasActive) {
      lastBlocking = { blocked: true, state: 'in_flight', solicitPostId: qId };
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
      lastFailed = { blocked: false, state: 'failed_incomplete', solicitPostId: qId };
    }
  }

  if (lastBlocking) return lastBlocking;
  if (lastFailed) return lastFailed;
  return { blocked: false, state: null, solicitPostId: null };
}

/** 过滤帖子载荷与结构字段（保留结构引用和时间，隐藏时剥离正文与敏感字段）。 */
export function filterPostForViewer<T extends {
  readonly id: number;
  readonly payload: Readonly<Record<string, unknown>>;
}>(
  post: T,
  ctx: BlindVisibilityContext,
  viewer: VisibilityViewer = 'external',
): T & { readonly hidden?: boolean; readonly blindPending?: boolean; readonly reason?: string } {
  if (viewer === 'internal_gather' || !ctx.hiddenPostIds.has(post.id)) {
    return post;
  }
  const safePayload: Record<string, unknown> = {
    hidden: true,
    blindPending: true,
    reason: BLIND_VISIBILITY_REASON,
  };
  for (const [key, val] of Object.entries(post.payload)) {
    if (!ALLOWED_HIDDEN_POST_PAYLOAD_KEYS.has(key)) continue;
    safePayload[key] = key === 'activityText' ? BLIND_HIDDEN_ACTIVITY_TEXT : val;
  }
  if (safePayload['activityText'] === undefined) {
    safePayload['activityText'] = BLIND_HIDDEN_ACTIVITY_TEXT;
  }
  return {
    ...post,
    payload: safePayload,
    hidden: true,
    blindPending: true,
    reason: BLIND_VISIBILITY_REASON,
  };
}

/** 过滤 Run 状态快照（隐藏时抹去 preview / activityText / stopEvidence 明文并附隐藏标记）。 */
export function filterRunStatusForViewer<T extends {
  readonly runId: string;
  readonly activityText: string | null;
}>(
  run: T,
  ctx: BlindVisibilityContext,
  viewer: VisibilityViewer = 'external',
): T & {
  readonly stopEvidence?: StopEvidence | null;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly visibilityReason?: string;
  readonly preview?: string | null;
  readonly reportPreview?: string | null;
  readonly reportPath?: string | null;
  readonly diffPath?: string | null;
} {
  if (viewer === 'internal_gather' || !ctx.hiddenRunIds.has(run.runId)) {
    return run;
  }
  const { originalStatus: _os, originalReason: _or, ...safeRun } = run as T & {
    readonly originalStatus?: string | null;
    readonly originalReason?: string | null;
  };
  return {
    ...(safeRun as T),
    turnId: null,
    stopEvidence: null,
    activityText: BLIND_HIDDEN_ACTIVITY_TEXT,
    hidden: true,
    blindPending: true,
    visibilityReason: BLIND_VISIBILITY_REASON,
    preview: null,
    reportPreview: null,
    reportPath: null,
    diffPath: null,
  };
}

/** 过滤 Run 详情（隐藏时彻底剥离 input/binding/threadId/turnId/sessionKey/memoryKey/stopEvidence/result/filesPath）。 */
export function filterRunDetailForViewer<T extends {
  readonly runId: string;
  readonly activityText: string | null;
  readonly sessionKey: string | null;
  readonly memoryKey: string | null;
  readonly turnId: string | null;
  readonly input: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>> | null;
}>(
  detail: T,
  ctx: BlindVisibilityContext,
  viewer: VisibilityViewer = 'external',
): T & {
  readonly stopEvidence?: StopEvidence | null;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly visibilityReason?: string;
  readonly preview?: string | null;
  readonly reportPreview?: string | null;
  readonly reportPath?: string | null;
  readonly diffPath?: string | null;
} {
  if (viewer === 'internal_gather' || !ctx.hiddenRunIds.has(detail.runId)) {
    return detail;
  }
  const safeExec: Record<string, unknown> = {};
  for (const k of ['progress', 'phase', 'stage', 'inlinePeerActive']) {
    if (detail.execution[k] !== undefined) safeExec[k] = detail.execution[k];
  }
  const { originalStatus: _os, originalReason: _or, ...safeDetail } = detail as T & {
    readonly originalStatus?: string | null;
    readonly originalReason?: string | null;
  };
  return {
    ...(safeDetail as T),
    activityText: BLIND_HIDDEN_ACTIVITY_TEXT,
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    stopEvidence: null,
    input: {},
    execution: safeExec,
    binding: {},
    result: null,
    hidden: true,
    blindPending: true,
    visibilityReason: BLIND_VISIBILITY_REASON,
    preview: null,
    reportPreview: null,
    reportPath: null,
    diffPath: null,
  };
}

/** Artifact 磁盘读取前盲审拦截判定（支持按 runId 或 postId 检查）。 */
export function checkArtifactBlindBlock(
  ctx: BlindVisibilityContext,
  target: { readonly runId?: string | null; readonly postId?: number | null },
  viewer: VisibilityViewer = 'external',
): BlockedArtifactProjection | null {
  if (viewer === 'internal_gather') return null;
  const runHidden = typeof target.runId === 'string' && ctx.hiddenRunIds.has(target.runId);
  const postHidden = typeof target.postId === 'number' && ctx.hiddenPostIds.has(target.postId);
  if (!runHidden && !postHidden) return null;
  return {
    blocked: true,
    content: null,
    offset: null,
    nextOffset: null,
    totalBytes: null,
    hasMore: false,
    hidden: true,
    blindPending: true,
    reason: BLIND_VISIBILITY_REASON,
  };
}

const SENSITIVE_SESSION_KEYS: ReadonlySet<string> = new Set([
  'sessionKey',
  'memoryKey',
  'threadId',
  'sessionId',
  'resumeSessionId',
]);

/** 剥离成员投影中的敏感会话/线程关联键（外部视角统一调用）。 */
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

/** 剥离控制帖外部投影中的内部 canonicalIntent、敏感会话键及嵌套 intent 会话字段，严防经 request / case_detail 侧信道泄漏。 */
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

/** 看板投影过滤：盲审未公开时隐藏正文、hasReport/hasDiff 置 false、artifactBytes 置 0。 */
export function filterBoardEntryForViewer<T extends {
  readonly runId: string;
  readonly summary?: string;
  readonly hasReport?: boolean;
  readonly hasDiff?: boolean;
  readonly artifactBytes?: number;
}>(
  entry: T,
  ctx: BlindVisibilityContext,
  viewer: VisibilityViewer = 'external',
): T & { readonly hidden?: boolean; readonly blindPending?: boolean } {
  if (viewer === 'internal_gather' || !ctx.hiddenRunIds.has(entry.runId)) {
    return entry;
  }
  const out = {
    ...entry,
    hasReport: false,
    hasDiff: false,
    artifactBytes: 0,
    hidden: true,
    blindPending: true,
  };
  delete (out as { summary?: string }).summary;
  return out;
}
