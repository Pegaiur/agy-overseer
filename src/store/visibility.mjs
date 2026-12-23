// v4 单一盲审可见性过滤器：在独立评审齐卷 broadcast(ref_post_id = Q) 落账前统一屏蔽 reply 帖与评审 Run 的正文/预览/路径与切片。
import { ACTIVE_RUN_STATUSES, isPlainObject, isUnresolvedUnknownRun } from '../shared/primitives.mjs';
import { parseStoredJson } from './common.mjs';

const ACTIVE_RUN_STATUS_SET = new Set(ACTIVE_RUN_STATUSES);
const BLIND_QUERY_CHUNK_SIZE = 100;
const stmtCacheByDb = new WeakMap();

const SQL_BLOCKING_POSTS = `SELECT id, kind, ref_post_id, from_member, to_members_json, payload_json
     FROM posts
     WHERE case_id = ? AND kind IN ('solicit','broadcast','reply')`;
const SQL_BLOCKING_RUNS = 'SELECT id, trigger_post_id, status FROM runs WHERE case_id = ?';
const SQL_BLIND_POSTS_SINGLE = `SELECT id, kind, ref_post_id, source_run_id, from_member, to_members_json, payload_json
     FROM posts
     WHERE case_id = ? AND kind IN ('solicit','broadcast','reply','ask','handover')`;
const SQL_BLIND_RUNS_SINGLE = 'SELECT id, trigger_post_id, status, released_at FROM runs WHERE case_id = ?';
const SQL_UNPUBLISHED_BLIND_SOLICITS = `SELECT q.id, q.kind, q.ref_post_id, q.source_run_id, q.from_member, q.to_members_json, q.payload_json
     FROM posts q
     WHERE q.case_id = ?
       AND q.kind = 'solicit'
       AND json_type(q.payload_json, '$.independentReview') = 'true'
       AND json_extract(q.payload_json, '$.independentReview') = 1
       AND NOT EXISTS (
         SELECT 1 FROM posts b
         WHERE b.kind = 'broadcast'
           AND b.ref_post_id = q.id
           AND b.case_id = q.case_id
       )
     ORDER BY q.id ASC`;

function getCachedStatement(db, key, sql) {
  let cache = stmtCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    stmtCacheByDb.set(db, cache);
  }
  let stmt = cache.get(key);
  if (!stmt) {
    stmt = db.prepare(sql);
    cache.set(key, stmt);
  }
  return stmt;
}

/**
 * 在 Store/子域初始化时预编译 4 条固定盲审查询语句（幂等，按连接缓存）。
 */
export function initVisibilityStatements(db) {
  getCachedStatement(db, 'blocking_posts', SQL_BLOCKING_POSTS);
  getCachedStatement(db, 'blocking_runs', SQL_BLOCKING_RUNS);
  getCachedStatement(db, 'blind_posts_single', SQL_BLIND_POSTS_SINGLE);
  getCachedStatement(db, 'blind_runs_single', SQL_BLIND_RUNS_SINGLE);
  getCachedStatement(db, 'unpublished_blind_solicits', SQL_UNPUBLISHED_BLIND_SOLICITS);
}

export const BLIND_REVIEW_PENDING_REASON = 'blind_review_pending';
export const BLIND_REVIEW_PROGRESS_TEXT = '盲审进行中（齐卷广播前已屏蔽内容）';

const ALLOWED_BLIND_POST_PAYLOAD_KEYS = Object.freeze([
  'independentReview',
  'status',
  'progress',
  'memberId',
  'completed',
  'activityText',
]);

function readRowPayload(row) {
  if (!row || typeof row.payload_json !== 'string') return {};
  return parseStoredJson(row.payload_json, 'posts.payload_json') ?? {};
}

/**
 * 读取 SQLite 原始 ask/handover 行的发起 Run ID：
 * 对轮内 ask（source_run_id IS NULL）同步识别 payload.parentRunId，确保纳入盲审传递闭包。
 */
function readPeerOriginRunIdFromRow(row) {
  if (typeof row?.source_run_id === 'string' && row.source_run_id) return row.source_run_id;
  if (row?.kind === 'ask') {
    const payload = readRowPayload(row);
    if (typeof payload.parentRunId === 'string' && payload.parentRunId.trim()) {
      return payload.parentRunId.trim();
    }
  }
  return null;
}

function isBlindSolicitRow(row) {
  return Boolean(row && row.kind === 'solicit' && readRowPayload(row).independentReview === true);
}

/**
 * 基于某 Case 的原始 SQLite 行构建盲审可见性上下文（单一真相源）。
 */
export function buildBlindVisibilityContext(posts = [], runs = []) {
  const blindSolicitIds = new Set();
  const publishedSolicitIds = new Set();

  for (const post of posts) {
    if (!post) continue;
    const id = post.id ?? null;
    if (post.kind === 'solicit' && id !== null && isBlindSolicitRow(post)) {
      blindSolicitIds.add(id);
    } else if (post.kind === 'broadcast' && post.ref_post_id !== null && post.ref_post_id !== undefined) {
      publishedSolicitIds.add(post.ref_post_id);
    }
  }

  const unpublishedBlindSolicitIds = new Set();
  for (const qId of blindSolicitIds) {
    if (!publishedSolicitIds.has(qId)) {
      unpublishedBlindSolicitIds.add(qId);
    }
  }

  const hiddenReplyPostIds = new Set();
  const hiddenPeerPostIds = new Set();
  const hiddenReturnSolicitPostIds = new Set();
  const hiddenRunIds = new Set();

  if (unpublishedBlindSolicitIds.size > 0) {
    for (const post of posts) {
      if (!post || post.kind !== 'reply') continue;
      if (post.ref_post_id !== null && post.ref_post_id !== undefined && unpublishedBlindSolicitIds.has(post.ref_post_id)) {
        if (post.id !== null && post.id !== undefined) hiddenReplyPostIds.add(post.id);
        if (typeof post.source_run_id === 'string' && post.source_run_id) hiddenRunIds.add(post.source_run_id);
      }
    }

    for (const run of runs) {
      if (!run) continue;
      if (run.trigger_post_id !== null && run.trigger_post_id !== undefined && unpublishedBlindSolicitIds.has(run.trigger_post_id)) {
        if (typeof run.id === 'string' && run.id) hiddenRunIds.add(run.id);
      }
    }

    // 传递闭包：ask/handover 若源于隐藏 Run，则其触发的子 Run、子 reply 与返航续跑 solicit/Run 一并隐藏
    let changed = true;
    while (changed) {
      changed = false;
      for (const post of posts) {
        if (!post) continue;
        const pId = post.id ?? null;
        const refId = post.ref_post_id ?? null;
        const srcRun = post.source_run_id ?? null;

        if (post.kind === 'ask' || post.kind === 'handover') {
          const originRun = readPeerOriginRunIdFromRow(post);
          if (
            pId !== null &&
            !hiddenPeerPostIds.has(pId) &&
            typeof originRun === 'string' &&
            hiddenRunIds.has(originRun)
          ) {
            hiddenPeerPostIds.add(pId);
            changed = true;
          }
          continue;
        }

        if (post.kind === 'solicit') {
          const payload = readRowPayload(post);
          const returnFrom = payload.returnFromAsk ?? null;
          if (
            pId !== null &&
            !unpublishedBlindSolicitIds.has(pId) &&
            !hiddenReturnSolicitPostIds.has(pId) &&
            (
              (refId !== null && hiddenPeerPostIds.has(refId)) ||
              (returnFrom !== null && hiddenPeerPostIds.has(returnFrom)) ||
              (typeof srcRun === 'string' && hiddenRunIds.has(srcRun))
            )
          ) {
            hiddenReturnSolicitPostIds.add(pId);
            changed = true;
          }
          continue;
        }

        if (post.kind === 'reply') {
          if (
            refId !== null &&
            (hiddenPeerPostIds.has(refId) || hiddenReturnSolicitPostIds.has(refId))
          ) {
            if (pId !== null && !hiddenReplyPostIds.has(pId)) {
              hiddenReplyPostIds.add(pId);
              changed = true;
            }
            if (typeof srcRun === 'string' && srcRun && !hiddenRunIds.has(srcRun)) {
              hiddenRunIds.add(srcRun);
              changed = true;
            }
          }
        }
      }

      for (const run of runs) {
        if (!run || typeof run.id !== 'string' || !run.id || hiddenRunIds.has(run.id)) continue;
        const trig = run.trigger_post_id ?? null;
        if (
          trig !== null &&
          (hiddenPeerPostIds.has(trig) || hiddenReturnSolicitPostIds.has(trig))
        ) {
          hiddenRunIds.add(run.id);
          changed = true;
        }
      }
    }
  }

  return {
    blindSolicitIds,
    publishedSolicitIds,
    unpublishedBlindSolicitIds,
    hiddenReplyPostIds,
    hiddenPeerPostIds,
    hiddenReturnSolicitPostIds,
    hiddenRunIds,
    hasActiveBlindReview: unpublishedBlindSolicitIds.size > 0,
  };
}

/**
 * 判定未广播独立盲审 Q 的三态：
 * - in_flight：仍有活跃评审 Run（阻止 resume(next='review')）
 * - ready_to_publish：已齐卷待公开（阻止 resume(next='review')）
 * - failed_incomplete：全部评审 Run 均已终态且缺必答卷（允许显式重审，旧 Q 仍永久封存）
 */
export function findBlockingBlindSolicit(posts = [], runs = []) {
  const publishedSolicitIds = new Set();
  const blindSolicits = [];
  const repliesBySolicit = new Map();

  for (const post of posts) {
    if (!post) continue;
    const id = post.id ?? null;
    if (post.kind === 'broadcast') {
      if (post.ref_post_id !== null && post.ref_post_id !== undefined) {
        publishedSolicitIds.add(post.ref_post_id);
      }
    } else if (post.kind === 'solicit' && id !== null && isBlindSolicitRow(post)) {
      blindSolicits.push(post);
    } else if (post.kind === 'reply') {
      const refId = post.ref_post_id ?? null;
      const from = post.from_member ?? null;
      if (refId !== null && from) {
        let set = repliesBySolicit.get(refId);
        if (!set) {
          set = new Set();
          repliesBySolicit.set(refId, set);
        }
        set.add(from);
      }
    }
  }

  let lastFailedSolicitId = null;
  for (const q of blindSolicits) {
    const qId = q.id;
    if (qId === null || publishedSolicitIds.has(qId)) continue;
    const rawTo = typeof q.to_members_json === 'string'
      ? parseStoredJson(q.to_members_json, 'posts.to_members_json')
      : [];
    const required = Array.isArray(rawTo) ? rawTo.filter((id) => typeof id === 'string' && id.trim()) : [];
    const replied = repliesBySolicit.get(qId) || new Set();
    const missing = required.filter((id) => !replied.has(id));
    let inFlightCount = 0;
    for (const run of runs) {
      if (run && run.trigger_post_id === qId && ACTIVE_RUN_STATUS_SET.has(run.status)) {
        inFlightCount += 1;
      }
    }
    if (inFlightCount > 0) {
      return { blocked: true, solicitPostId: qId, pendingSolicitId: qId, state: 'in_flight', inFlightCount };
    }
    if (required.length > 0 && missing.length === 0) {
      return { blocked: true, solicitPostId: qId, pendingSolicitId: qId, state: 'ready_to_publish', inFlightCount: 0 };
    }
    lastFailedSolicitId = qId;
  }
  if (lastFailedSolicitId !== null) {
    return {
      blocked: false,
      solicitPostId: lastFailedSolicitId,
      pendingSolicitId: lastFailedSolicitId,
      state: 'failed_incomplete',
      inFlightCount: 0,
    };
  }
  return { blocked: false, solicitPostId: null, pendingSolicitId: null, state: null, inFlightCount: 0 };
}

function summarizeRunRuntime(runs = []) {
  let activeRunCount = 0;
  const unresolvedRunIds = [];
  for (const run of runs) {
    if (!run) continue;
    if (ACTIVE_RUN_STATUS_SET.has(run.status)) activeRunCount += 1;
    if (isUnresolvedUnknownRun(run) && typeof run.id === 'string' && run.id) {
      unresolvedRunIds.push(run.id);
    }
  }
  return { activeRunCount, unresolvedRunIds };
}

/**
 * 同步构建单个 Case 的完整可见性与阻断态快照（永久封存上下文 + 实时 blockingBlind + 活跃数/未释放 unknown）。
 */
export function buildCaseVisibilitySnapshot(posts = [], runs = []) {
  const blindCtx = buildBlindVisibilityContext(posts, runs);
  const rawBlocking = findBlockingBlindSolicit(posts, runs);
  const { activeRunCount, unresolvedRunIds } = summarizeRunRuntime(runs);
  return {
    blindCtx,
    blockingBlind: {
      blocked: rawBlocking.blocked,
      state: rawBlocking.state,
      solicitPostId: rawBlocking.solicitPostId,
    },
    activeRunCount,
    unresolvedRunIds,
  };
}

/**
 * 从数据库读取某 Case 是否存在阻止 resume(next='review') 的未广播盲审 Q（仅扫必要列）。
 */
export function loadBlockingBlindSolicit(db, caseId) {
  if (!db || !caseId) {
    return { blocked: false, solicitPostId: null, pendingSolicitId: null, state: null, inFlightCount: 0 };
  }
  const posts = getCachedStatement(db, 'blocking_posts', SQL_BLOCKING_POSTS).all(caseId);
  const runs = getCachedStatement(db, 'blocking_runs', SQL_BLOCKING_RUNS).all(caseId);
  return findBlockingBlindSolicit(posts, runs);
}

/**
 * 从数据库读取某 Case 的完整可见性与实时阻断快照（轻量查询仅扫必要列，按连接缓存预编译语句）。
 */
export function loadCaseVisibilityContext(db, caseId) {
  if (!db || !caseId) {
    return buildCaseVisibilitySnapshot([], []);
  }
  const posts = getCachedStatement(db, 'blind_posts_single', SQL_BLIND_POSTS_SINGLE).all(caseId);
  const runs = getCachedStatement(db, 'blind_runs_single', SQL_BLIND_RUNS_SINGLE).all(caseId);
  return buildCaseVisibilitySnapshot(posts, runs);
}

/**
 * 从数据库读取某 Case 的盲审可见性上下文（轻量查询仅扫必要列，按连接缓存预编译语句）。
 */
export function loadBlindVisibilityContext(db, caseId) {
  return loadCaseVisibilityContext(db, caseId).blindCtx;
}

function createEmptyBlindVisibilityContext() {
  return {
    blindSolicitIds: new Set(),
    publishedSolicitIds: new Set(),
    unpublishedBlindSolicitIds: new Set(),
    hiddenReplyPostIds: new Set(),
    hiddenPeerPostIds: new Set(),
    hiddenReturnSolicitPostIds: new Set(),
    hiddenRunIds: new Set(),
    hasActiveBlindReview: false,
  };
}

/**
 * 轻量读取单个 Case 状态轮询所需的盲审与阻断快照：
 * - 复用调用方已查出的活跃/未释放 unknown runs，避免重复读取 runs 表；
 * - 无未公开独立盲审 Q 时直接短路，零读取历史 reply/broadcast/ask/handover 与终态 runs；
 * - 存在未公开盲审 Q 时仅查其关联 reply，仅当有非直属触发的在途/未释放 Run 时才补算传递闭包。
 */
export function loadCaseStatusVisibilityContext(db, caseId, runtimeRuns = []) {
  const { activeRunCount, unresolvedRunIds } = summarizeRunRuntime(runtimeRuns);
  if (!db || !caseId) {
    return {
      blindCtx: createEmptyBlindVisibilityContext(),
      blockingBlind: { blocked: false, state: null, solicitPostId: null },
      activeRunCount,
      unresolvedRunIds,
    };
  }
  const unpublishedSolicits = getCachedStatement(
    db,
    'unpublished_blind_solicits',
    SQL_UNPUBLISHED_BLIND_SOLICITS,
  ).all(caseId);
  if (unpublishedSolicits.length === 0) {
    return {
      blindCtx: createEmptyBlindVisibilityContext(),
      blockingBlind: { blocked: false, state: null, solicitPostId: null },
      activeRunCount,
      unresolvedRunIds,
    };
  }

  const unpublishedIds = new Set();
  const qIds = [];
  for (const q of unpublishedSolicits) {
    if (q.id !== null && q.id !== undefined) {
      unpublishedIds.add(q.id);
      qIds.push(q.id);
    }
  }
  const replyRows = [];
  for (let i = 0; i < qIds.length; i += BLIND_QUERY_CHUNK_SIZE) {
    const chunk = qIds.slice(i, i + BLIND_QUERY_CHUNK_SIZE);
    const n = chunk.length;
    const placeholders = Array(n).fill('?').join(',');
    const rows = getCachedStatement(
      db,
      `blind_replies_for_solicits:${n}`,
      `SELECT 'reply' AS kind, ref_post_id, from_member
       FROM posts
       WHERE case_id = ? AND kind = 'reply' AND ref_post_id IN (${placeholders})`,
    ).all(caseId, ...chunk);
    for (const r of rows) replyRows.push(r);
  }
  const rawBlocking = findBlockingBlindSolicit(
    [...unpublishedSolicits, ...replyRows],
    runtimeRuns,
  );

  let blindCtx;
  if (runtimeRuns.length === 0) {
    blindCtx = {
      ...createEmptyBlindVisibilityContext(),
      blindSolicitIds: new Set(unpublishedIds),
      unpublishedBlindSolicitIds: unpublishedIds,
      hasActiveBlindReview: true,
    };
  } else if (runtimeRuns.every((r) => r && r.trigger_post_id !== null && unpublishedIds.has(r.trigger_post_id))) {
    blindCtx = {
      ...createEmptyBlindVisibilityContext(),
      blindSolicitIds: new Set(unpublishedIds),
      unpublishedBlindSolicitIds: unpublishedIds,
      hiddenRunIds: new Set(runtimeRuns.map((r) => r.id)),
      hasActiveBlindReview: true,
    };
  } else {
    blindCtx = loadBlindVisibilityContext(db, caseId);
  }

  return {
    blindCtx,
    blockingBlind: {
      blocked: rawBlocking.blocked,
      state: rawBlocking.state,
      solicitPostId: rawBlocking.solicitPostId,
    },
    activeRunCount,
    unresolvedRunIds,
  };
}

/**
 * 批量读取多个 Case 的完整可见性与实时阻断快照（按 100 条分块 + 连接级预编译缓存，消除分页读 N+1）。
 */
export function loadCaseVisibilityContextMap(db, caseIds) {
  const result = new Map();
  if (caseIds.length === 0) return result;
  const uniqueIds = [...new Set(caseIds)];

  const postsByCase = new Map();
  const runsByCase = new Map();
  for (let i = 0; i < uniqueIds.length; i += BLIND_QUERY_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + BLIND_QUERY_CHUNK_SIZE);
    const n = chunk.length;
    const placeholders = Array(n).fill('?').join(',');
    const postRows = getCachedStatement(
      db,
      `blind_posts_batch:${n}`,
      `SELECT case_id, id, kind, ref_post_id, source_run_id, from_member, to_members_json, payload_json
       FROM posts
       WHERE case_id IN (${placeholders}) AND kind IN ('solicit','broadcast','reply','ask','handover')`,
    ).all(...chunk);
    for (const row of postRows) {
      let list = postsByCase.get(row.case_id);
      if (!list) {
        list = [];
        postsByCase.set(row.case_id, list);
      }
      list.push(row);
    }
    const runRows = getCachedStatement(
      db,
      `blind_runs_batch:${n}`,
      `SELECT case_id, id, trigger_post_id, status, released_at
       FROM runs
       WHERE case_id IN (${placeholders})`,
    ).all(...chunk);
    for (const row of runRows) {
      let list = runsByCase.get(row.case_id);
      if (!list) {
        list = [];
        runsByCase.set(row.case_id, list);
      }
      list.push(row);
    }
  }

  for (const caseId of uniqueIds) {
    result.set(
      caseId,
      buildCaseVisibilitySnapshot(postsByCase.get(caseId) ?? [], runsByCase.get(caseId) ?? []),
    );
  }
  return result;
}

/**
 * 批量读取多个 Case 的盲审可见性上下文（复用 loadCaseVisibilityContextMap）。
 */
export function loadBlindVisibilityContextMap(db, caseIds) {
  const fullMap = loadCaseVisibilityContextMap(db, caseIds);
  const result = new Map();
  for (const [caseId, snap] of fullMap.entries()) {
    result.set(caseId, snap.blindCtx);
  }
  return result;
}

/**
 * 判断 hydrated Post 对象是否处于未公开盲审屏蔽状态。
 */
export function isPostHiddenByBlindReview(post, blindCtx) {
  if (!post || !blindCtx || !blindCtx.hasActiveBlindReview) return false;
  const id = post.id ?? null;
  const refId = post.refPostId ?? null;
  const srcRunId = post.sourceRunId ?? null;

  if (post.kind === 'reply') {
    if (refId !== null && blindCtx.unpublishedBlindSolicitIds.has(refId)) return true;
    if (refId !== null && blindCtx.hiddenPeerPostIds.has(refId)) return true;
    if (refId !== null && blindCtx.hiddenReturnSolicitPostIds.has(refId)) return true;
    if (id !== null && blindCtx.hiddenReplyPostIds.has(id)) return true;
  }
  if (post.kind === 'solicit' && id !== null && blindCtx.hiddenReturnSolicitPostIds.has(id)) {
    return true;
  }
  if (post.kind === 'delivery' && typeof srcRunId === 'string' && blindCtx.hiddenRunIds.has(srcRunId)) {
    return true;
  }
  if (post.kind === 'ask' || post.kind === 'handover') {
    const originRun = (typeof srcRunId === 'string' && srcRunId)
      ? srcRunId
      : (post.kind === 'ask' && typeof post.payload?.parentRunId === 'string' && post.payload.parentRunId.trim()
          ? post.payload.parentRunId.trim()
          : null);
    if (id !== null && blindCtx.hiddenPeerPostIds.has(id)) return true;
    if (typeof originRun === 'string' && blindCtx.hiddenRunIds.has(originRun)) return true;
  }
  return false;
}

/**
 * 判断 hydrated Run 对象是否处于未公开盲审屏蔽状态。
 */
export function isRunHiddenByBlindReview(run, blindCtx) {
  if (!run || !blindCtx || !blindCtx.hasActiveBlindReview) return false;
  const runId = run.id ?? run.runId ?? null;
  const triggerPostId = run.triggerPostId ?? null;
  if (triggerPostId !== null && blindCtx.unpublishedBlindSolicitIds.has(triggerPostId)) {
    return true;
  }
  if (triggerPostId !== null && blindCtx.hiddenPeerPostIds.has(triggerPostId)) {
    return true;
  }
  if (triggerPostId !== null && blindCtx.hiddenReturnSolicitPostIds.has(triggerPostId)) {
    return true;
  }
  if (typeof runId === 'string' && blindCtx.hiddenRunIds.has(runId)) {
    return true;
  }
  return false;
}

/**
 * 对 Post 投影应用单一盲审可见性过滤器（仅内部齐卷读取 viewer==='internal_gather' 放行原文）。
 */
export function projectPostForVisibility(post, blindCtx, { viewer = 'external' } = {}) {
  if (!post) return null;
  if (viewer === 'internal_gather' || !isPostHiddenByBlindReview(post, blindCtx)) {
    return post;
  }
  const origPayload = isPlainObject(post.payload) ? post.payload : {};
  const safePayload = {};
  for (const key of ALLOWED_BLIND_POST_PAYLOAD_KEYS) {
    if (Object.hasOwn(origPayload, key)) {
      safePayload[key] = key === 'activityText' ? BLIND_REVIEW_PROGRESS_TEXT : origPayload[key];
    }
  }
  safePayload.blindPending = true;
  safePayload.reason = BLIND_REVIEW_PENDING_REASON;

  return {
    id: post.id,
    caseId: post.caseId,
    segment: post.segment,
    kind: post.kind,
    fromMember: post.fromMember ?? null,
    toMembers: Array.isArray(post.toMembers) ? post.toMembers : [],
    refPostId: post.refPostId ?? null,
    sourceRunId: post.sourceRunId ?? null,
    createdAt: post.createdAt,
    payload: safePayload,
    hidden: true,
    blindPending: true,
    reason: BLIND_REVIEW_PENDING_REASON,
  };
}

/**
 * 对 Run 投影应用单一盲审可见性过滤器：屏蔽 preview / reportPreview / result / 路径 / 正文，仅保留执行进度。
 */
export function projectRunForVisibility(run, blindCtx, { viewer = 'external' } = {}) {
  if (!run) return null;
  if (viewer === 'internal_gather' || !isRunHiddenByBlindReview(run, blindCtx)) {
    return run;
  }
  const runId = run.runId ?? run.id;
  return {
    id: runId,
    runId,
    caseId: run.caseId,
    segment: run.segment,
    triggerPostId: run.triggerPostId,
    memberId: run.memberId,
    workspaceId: run.workspaceId ?? null,
    adapter: run.adapter,
    purpose: run.purpose,
    access: run.access,
    status: run.status,
    reason: run.reason ?? null,
    sendState: run.sendState ?? 'none',
    activityText: BLIND_REVIEW_PROGRESS_TEXT,
    execution: run.execution ?? null,
    createdAt: run.createdAt,
    startedAt: run.startedAt ?? null,
    updatedAt: run.updatedAt,
    endedAt: run.endedAt ?? null,
    releasedAt: run.releasedAt ?? null,
    result: null,
    preview: null,
    reportPreview: null,
    reportPath: null,
    diffPath: null,
    hidden: true,
    blindPending: true,
    visibilityReason: BLIND_REVIEW_PENDING_REASON,
  };
}

/**
 * 构造盲审未公开时的统一产物屏蔽返回（零磁盘读、零路径/正文/长度泄漏）。
 */
export function makeBlindArtifactBlockedResult({ kind, runId = null, postId = null, status = null }) {
  return {
    kind,
    ...(runId ? { runId } : {}),
    ...(postId !== null ? { postId } : {}),
    status,
    hidden: true,
    blindPending: true,
    reason: BLIND_REVIEW_PENDING_REASON,
    content: null,
    offset: null,
    nextOffset: null,
    totalBytes: null,
    hasMore: false,
  };
}
