// v4 posts 只追加写入与查询子域：request_id 跨端幂等、同 Run (source_run_id, kind) 唯一、答卷去重与齐卷广播唯一。
import { ContractError, ERROR_CODES, canonicalJson } from '../shared/contract.mjs';
import { POST_KINDS, isPlainObject } from '../shared/primitives.mjs';
import { createExitFact } from '../shared/protocol.mjs';
import { decodeWorkspaceInputPath, foldPathForCompare } from '../shared/workspace.mjs';
import { parseStoredJson } from './common.mjs';
import {
  initVisibilityStatements,
  loadBlindVisibilityContext,
  loadBlockingBlindSolicit,
  projectPostForVisibility,
} from './visibility.mjs';

const POST_KIND_SET = new Set(POST_KINDS);

function foldTargetPathSafe(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const decoded = decodeWorkspaceInputPath(rawPath);
  if (decoded.ok) return foldPathForCompare(decoded.path);
  return foldPathForCompare(rawPath.trim());
}

/**
 * 将 posts 行反序列化为规范对象。
 */
export function hydratePost(row) {
  if (!row) return null;
  const toMembersParsed = parseStoredJson(row.to_members_json, 'posts.to_members_json');
  const payloadParsed = parseStoredJson(row.payload_json, 'posts.payload_json');
  const receiptParsed = row.receipt_json !== null ? parseStoredJson(row.receipt_json, 'posts.receipt_json') : null;
  return {
    id: row.id,
    caseId: row.case_id,
    segment: row.segment,
    kind: row.kind,
    fromMember: row.from_member ?? null,
    toMembers: Array.isArray(toMembersParsed) ? toMembersParsed : [],
    refPostId: row.ref_post_id ?? null,
    sourceRunId: row.source_run_id ?? null,
    requestId: row.request_id ?? null,
    payload: isPlainObject(payloadParsed) ? payloadParsed : {},
    receipt: isPlainObject(receiptParsed) ? receiptParsed : null,
    createdAt: row.created_at,
  };
}

/**
 * 兼容旧版（da98022 及更早，未写入 ephemeralTriState）已受理的 start 控制帖：
 * 旧版将显式 ephemeral: false 折叠为省略，重放时允许剥离顶层 ephemeral: false 与旧规范意图比对；
 * 新版 start 控制帖（ephemeralTriState === true）严格区分省略 / true / false 三态。
 */
function isLegacyFoldedEphemeralFalseReplayMatch(existingPost, storedIntent, canonicalIntent) {
  if (existingPost?.payload?.action !== 'start') return false;
  if (existingPost?.payload?.ephemeralTriState === true) return false;
  let parsed;
  try {
    parsed = JSON.parse(canonicalIntent);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed) || parsed.action !== 'start' || parsed.ephemeral !== false) {
    return false;
  }
  delete parsed.ephemeral;
  return canonicalJson(parsed) === storedIntent;
}

/**
 * 校验 control 帖幂等重放：
 * - 允许跨 actor_subject / conversation_id 同号重放；
 * - 比较规范化业务意图 canonicalIntent（旧版 start 控制帖兼容折叠的 ephemeral: false）；
 * - 当调用方显式指定目标 cwd 时，词法折叠比对冻结 frozenCwd，不一致报 REQUEST_CONFLICT；省略目标沿用原冻结目录。
 */
export function verifyControlReplay({
  existingPost,
  canonicalIntent,
  frozenCwd = null,
  hasExplicitTarget = false,
}) {
  const storedIntent = existingPost?.payload?.canonicalIntent;
  const intentMatched =
    typeof storedIntent === 'string' &&
    (storedIntent === canonicalIntent ||
      isLegacyFoldedEphemeralFalseReplayMatch(existingPost, storedIntent, canonicalIntent));
  if (!intentMatched) {
    throw new ContractError(
      ERROR_CODES.REQUEST_CONFLICT,
      `requestId=${existingPost?.requestId ?? ''} 已被不同业务意图占用，拒绝重放。`,
    );
  }
  if (hasExplicitTarget) {
    if (frozenCwd === null) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `requestId=${existingPost?.requestId ?? ''} 显式指定了目标工作区，但未能解析为有效目录，拒绝跳过目录比对。`,
      );
    }
    const storedFolded = foldTargetPathSafe(existingPost?.payload?.frozenCwd);
    const incomingFolded = foldTargetPathSafe(frozenCwd);
    if (storedFolded !== null && incomingFolded !== null && storedFolded !== incomingFolded) {
      throw new ContractError(
        ERROR_CODES.REQUEST_CONFLICT,
        `requestId=${existingPost?.requestId ?? ''} 对应的目标工作目录不一致（原 ${existingPost.payload.frozenCwd}，新 ${frozenCwd}），拒绝重放。`,
      );
    }
  }
  return {
    matched: true,
    receipt: existingPost.receipt,
    post: existingPost,
  };
}

/**
 * 装配 posts 子域（支持独立事务方法与供 cases.mjs 复用的 *InTx 方法）。
 */
export function createPostsDomain(ctx) {
  const { db } = ctx;
  initVisibilityStatements(db);

  const stmtPostById = db.prepare('SELECT * FROM posts WHERE id = ?');
  const stmtControlByReq = db.prepare('SELECT * FROM posts WHERE request_id = ?');
  const stmtPostByRunAndKind = db.prepare('SELECT * FROM posts WHERE source_run_id = ? AND kind = ?');
  const stmtReplyByRefAndMember = db.prepare(
    "SELECT * FROM posts WHERE kind = 'reply' AND ref_post_id = ? AND from_member = ?",
  );
  const stmtBroadcastByRef = db.prepare(
    "SELECT * FROM posts WHERE kind = 'broadcast' AND ref_post_id = ?",
  );
  const stmtRepliesForSolicit = db.prepare(
    "SELECT * FROM posts WHERE kind = 'reply' AND ref_post_id = ? ORDER BY id ASC",
  );
  const stmtPostsByCase = db.prepare(
    'SELECT * FROM posts WHERE case_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
  );
  const stmtLatestPostByCaseAndKind = db.prepare(
    'SELECT * FROM posts WHERE case_id = ? AND kind = ? ORDER BY id DESC LIMIT 1',
  );
  const stmtPostsByCaseAndKind = db.prepare(
    'SELECT * FROM posts WHERE case_id = ? AND kind = ? ORDER BY id ASC',
  );
  const stmtCurrentBlindQState = db.prepare(
    `SELECT p.id, p.kind, p.payload_json,
            EXISTS(SELECT 1 FROM posts b WHERE b.kind = 'broadcast' AND b.ref_post_id = p.id) AS has_broadcast
     FROM cases c
     LEFT JOIN posts p ON p.id = c.current_q
     WHERE c.id = ?`,
  );
  const stmtInsertPost = db.prepare(
    `INSERT INTO posts (
      case_id, segment, kind, from_member, to_members_json, ref_post_id,
      source_run_id, request_id, payload_json, receipt_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtUpdateCaseCurrentQ = db.prepare(
    'UPDATE cases SET current_q = ?, updated_at = ? WHERE id = ?',
  );

  function insertPostRowInTx({
    caseId,
    segment,
    kind,
    fromMember = null,
    toMembers = [],
    refPostId = null,
    sourceRunId = null,
    requestId = null,
    payload = {},
    receipt = null,
    createdAt = null,
  }) {
    if (!POST_KIND_SET.has(kind)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法 post.kind：${String(kind)}`);
    }
    if (kind === 'control' && (!requestId || !receipt)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'control 帖必须同时提供 requestId 与 receipt。');
    }
    if (kind !== 'control' && (requestId !== null || receipt !== null)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `非 control 帖（${kind}）禁止携带 requestId 或 receipt。`);
    }
    if (kind === 'reply' && (refPostId === null || !fromMember)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reply 帖必须提供 refPostId 与 fromMember。');
    }

    const ts = Number.isSafeInteger(createdAt) ? createdAt : ctx.clock();
    const res = stmtInsertPost.run(
      caseId,
      segment,
      kind,
      fromMember,
      JSON.stringify(Array.isArray(toMembers) ? toMembers : []),
      refPostId,
      sourceRunId,
      requestId,
      JSON.stringify(isPlainObject(payload) ? payload : {}),
      receipt !== null ? JSON.stringify(receipt) : null,
      ts,
    );
    const id = Number(res.lastInsertRowid);
    return hydratePost(stmtPostById.get(id));
  }

  function appendControlPostInTx({
    caseId,
    segment,
    fromMember = null,
    toMembers = [],
    refPostId = null,
    sourceRunId = null,
    requestId,
    payload = {},
    receipt,
    createdAt = null,
  }) {
    const existing = stmtControlByReq.get(requestId);
    if (existing) {
      throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `requestId 已被占用：${requestId}`);
    }
    const safePayload = isPlainObject(payload) ? { ...payload } : {};
    if (Object.hasOwn(safePayload, 'exit') && safePayload.exit !== undefined) {
      safePayload.exit = createExitFact(safePayload.exit);
    }
    return insertPostRowInTx({
      caseId,
      segment,
      kind: 'control',
      fromMember,
      toMembers,
      refPostId,
      sourceRunId,
      requestId,
      payload: safePayload,
      receipt,
      createdAt,
    });
  }

  function appendReplyPostInTx({
    caseId,
    segment,
    fromMember,
    refPostId,
    sourceRunId = null,
    payload = {},
    createdAt = null,
  }) {
    const existing = stmtReplyByRefAndMember.get(refPostId, fromMember);
    if (existing) {
      return { created: false, duplicate: true, post: hydratePost(existing) };
    }
    if (sourceRunId) {
      const dupByRun = stmtPostByRunAndKind.get(sourceRunId, 'reply');
      if (dupByRun) {
        return { created: false, duplicate: true, post: hydratePost(dupByRun) };
      }
    }
    const post = insertPostRowInTx({
      caseId,
      segment,
      kind: 'reply',
      fromMember,
      toMembers: [],
      refPostId,
      sourceRunId,
      requestId: null,
      payload,
      receipt: null,
      createdAt,
    });
    return { created: true, duplicate: false, post };
  }

  function appendBroadcastPostInTx({
    caseId,
    segment,
    refPostId = null,
    fromMember = null,
    toMembers = [],
    sourceRunId = null,
    payload = {},
    createdAt = null,
  }) {
    if (refPostId !== null) {
      const existing = stmtBroadcastByRef.get(refPostId);
      if (existing) {
        return { created: false, duplicate: true, post: hydratePost(existing) };
      }
    }
    if (sourceRunId) {
      const dupByRun = stmtPostByRunAndKind.get(sourceRunId, 'broadcast');
      if (dupByRun) {
        return { created: false, duplicate: true, post: hydratePost(dupByRun) };
      }
    }
    const post = insertPostRowInTx({
      caseId,
      segment,
      kind: 'broadcast',
      fromMember,
      toMembers,
      refPostId,
      sourceRunId,
      requestId: null,
      payload,
      receipt: null,
      createdAt,
    });
    return { created: true, duplicate: false, post };
  }

  function appendRunPostInTx({
    caseId,
    segment,
    kind,
    fromMember = null,
    toMembers = [],
    refPostId = null,
    sourceRunId,
    payload = {},
    createdAt = null,
  }) {
    if (kind === 'control') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'appendRunPostInTx 不接受 control 帖。');
    }
    if (kind === 'reply') {
      return appendReplyPostInTx({
        caseId,
        segment,
        fromMember,
        refPostId,
        sourceRunId,
        payload,
        createdAt,
      });
    }
    if (kind === 'broadcast' && refPostId !== null) {
      return appendBroadcastPostInTx({
        caseId,
        segment,
        refPostId,
        fromMember,
        toMembers,
        sourceRunId,
        payload,
        createdAt,
      });
    }
    if (sourceRunId) {
      const existing = stmtPostByRunAndKind.get(sourceRunId, kind);
      if (existing) {
        return { created: false, duplicate: true, post: hydratePost(existing) };
      }
    }
    const post = insertPostRowInTx({
      caseId,
      segment,
      kind,
      fromMember,
      toMembers,
      refPostId,
      sourceRunId,
      requestId: null,
      payload,
      receipt: null,
      createdAt,
    });
    return { created: true, duplicate: false, post };
  }

  function appendSolicitPostInTx({
    caseId,
    segment,
    fromMember = null,
    toMembers = [],
    refPostId = null,
    sourceRunId = null,
    payload = {},
    createdAt = null,
  }) {
    // P1-7 & N2 & P1-C：若原 current_q 为尚未公开且仍在途/待公开的独立盲审 Q，严禁被后续 solicit 覆盖；
    // 若旧盲审已确定失败且本次为显式重审 solicit(independentReview:true 且 explicitReviewRetry:true 或 phase:'review')，
    // 允许推进 current_q 指向新 Q（旧 Q 仍永久封存）。在插入新帖前评估旧盲审阻断态避免自扰。
    const curQState = stmtCurrentBlindQState.get(caseId);
    let preserveExistingBlindQ = false;
    if (curQState && curQState.id !== null && curQState.kind === 'solicit' && !curQState.has_broadcast) {
      const curQPayload = parseStoredJson(curQState.payload_json, 'posts.payload_json') ?? {};
      if (curQPayload.independentReview === true) {
        const isExplicitReReview =
          payload?.independentReview === true &&
          (payload?.explicitReviewRetry === true || payload?.phase === 'review');
        preserveExistingBlindQ = isExplicitReReview
          ? loadBlockingBlindSolicit(db, caseId).blocked
          : true;
      }
    }
    const post = insertPostRowInTx({
      caseId,
      segment,
      kind: 'solicit',
      fromMember,
      toMembers,
      refPostId,
      sourceRunId,
      requestId: null,
      payload,
      receipt: null,
      createdAt,
    });
    if (!preserveExistingBlindQ && !payload?.returnFromAsk) {
      stmtUpdateCaseCurrentQ.run(post.id, post.createdAt, caseId);
    }
    return post;
  }

  function getPostRawById(postId) {
    const row = stmtPostById.get(postId);
    return row ? hydratePost(row) : null;
  }

  function getPostByRunAndKind(sourceRunId, kind) {
    if (typeof sourceRunId !== 'string' || !sourceRunId.trim() || !POST_KIND_SET.has(kind)) {
      return null;
    }
    const row = stmtPostByRunAndKind.get(sourceRunId.trim(), kind);
    return row ? hydratePost(row) : null;
  }

  function listPostsByCaseRaw(caseId, { afterPostId = 0, limit = 100 } = {}) {
    const safeAfter = Number.isSafeInteger(afterPostId) && afterPostId >= 0 ? afterPostId : 0;
    const safeLimit = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 500) : 100;
    return stmtPostsByCase.all(caseId, safeAfter, safeLimit).map(hydratePost);
  }

  return {
    internal: {
      insertPostRowInTx,
      appendControlPostInTx,
      appendReplyPostInTx,
      appendBroadcastPostInTx,
      appendRunPostInTx,
      appendSolicitPostInTx,
      getPostRawById,
      getPostByRunAndKind,
      listPostsByCaseRaw,
      lookupControlRowByRequestId: (requestId) => stmtControlByReq.get(requestId) ?? null,
    },

    methods: {
      lookupControlByRequestId(requestId) {
        ctx.assertOpen();
        const row = stmtControlByReq.get(requestId);
        return row ? hydratePost(row) : null;
      },

      getPostById(postId, { viewer = 'external' } = {}) {
        ctx.assertOpen();
        const post = getPostRawById(postId);
        if (!post) return null;
        if (viewer === 'internal_gather') return post;
        const blindCtx = loadBlindVisibilityContext(db, post.caseId);
        return projectPostForVisibility(post, blindCtx, { viewer });
      },

      listPostsByCase(caseId, { afterPostId = 0, limit = 100, viewer = 'external' } = {}) {
        ctx.assertOpen();
        const posts = listPostsByCaseRaw(caseId, { afterPostId, limit });
        if (viewer === 'internal_gather') return posts;
        const blindCtx = loadBlindVisibilityContext(db, caseId);
        return posts.map((p) => projectPostForVisibility(p, blindCtx, { viewer }));
      },

      listRepliesForSolicit(refPostId, { viewer = 'external' } = {}) {
        ctx.assertOpen();
        const replies = stmtRepliesForSolicit.all(refPostId).map(hydratePost);
        if (viewer === 'internal_gather' || replies.length === 0) return replies;
        const blindCtx = loadBlindVisibilityContext(db, replies[0].caseId);
        return replies.map((p) => projectPostForVisibility(p, blindCtx, { viewer }));
      },

      getGatherBroadcastForSolicit(refPostId) {
        ctx.assertOpen();
        const row = stmtBroadcastByRef.get(refPostId);
        return row ? hydratePost(row) : null;
      },

      findLatestPostByCaseAndKind(caseId, kind, { viewer = 'external' } = {}) {
        ctx.assertOpen();
        if (!POST_KIND_SET.has(kind)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法 post.kind：${String(kind)}`);
        }
        const row = stmtLatestPostByCaseAndKind.get(caseId, kind);
        if (!row) return null;
        const post = hydratePost(row);
        if (viewer === 'internal_gather') return post;
        const blindCtx = loadBlindVisibilityContext(db, caseId);
        return projectPostForVisibility(post, blindCtx, { viewer });
      },

      listPostsByCaseAndKind(caseId, kind, { viewer = 'external' } = {}) {
        ctx.assertOpen();
        if (!POST_KIND_SET.has(kind)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法 post.kind：${String(kind)}`);
        }
        const posts = stmtPostsByCaseAndKind.all(caseId, kind).map(hydratePost);
        if (viewer === 'internal_gather' || posts.length === 0) return posts;
        const blindCtx = loadBlindVisibilityContext(db, caseId);
        return posts.map((p) => projectPostForVisibility(p, blindCtx, { viewer }));
      },

      appendSolicit(params) {
        ctx.assertOpen();
        return ctx.withTx(() => appendSolicitPostInTx(params));
      },

      appendReply(params) {
        ctx.assertOpen();
        return ctx.withTx(() => appendReplyPostInTx(params));
      },

      appendBroadcast(params) {
        ctx.assertOpen();
        return ctx.withTx(() => appendBroadcastPostInTx(params));
      },

      appendRunPost(params) {
        ctx.assertOpen();
        return ctx.withTx(() => appendRunPostInTx(params));
      },
    },
  };
}
