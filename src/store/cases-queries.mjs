// v4 Cases 纯读与看板投影子域：Keyset 分页、SQL 预编译缓存、页级盲审与活跃 Run 聚合、LEFT JOIN workspaces 与产物读取（零静态 node:sqlite）。
import { projectCompactCase, projectCompactRun, resolveCodexEphemeralPolicy } from '../shared/case.mjs';
import { ContractError, ERROR_CODES, RUN_STATUSES, isEphemeralRun, isUnresolvedUnknownRun } from '../shared/contract.mjs';
import { CASE_STATES, isActiveRunStatus, isPlainObject, isTerminalRunStatus } from '../shared/primitives.mjs';
import { projectExitEnvelope, projectLegacyExitEnvelope } from '../shared/protocol.mjs';
import { decodeWorkspaceInputPath, foldPathForCompare } from '../shared/workspace.mjs';
import {
  computeFilterHash,
  decodeCursor,
  encodeCursor,
  getFileBytesSafe,
  parseStoredJson,
  readStringUtf8Slice,
  readUtf8Slice,
  resolveAuthorizedArtifactPathForDir,
} from './common.mjs';
import { JOINED_WORKSPACE_COLUMNS_SQL, hydrateJoinedWorkspace } from './cases-workspaces.mjs';
import {
  loadBlindVisibilityContext,
  loadBlindVisibilityContextMap,
  loadCaseStatusVisibilityContext,
  loadCaseVisibilityContext,
  loadCaseVisibilityContextMap,
  makeBlindArtifactBlockedResult,
  projectPostForVisibility,
  projectRunForVisibility,
} from './visibility.mjs';

const RUN_STATUS_SET = new Set(RUN_STATUSES);
const CASE_STATE_SET = new Set(CASE_STATES);
const COMPACT_LIST_MAX_BYTES = 6144;
const ACTIVE_COUNT_CHUNK_SIZE = 50;

function packCompactRows({ asOf, rows, hasMore, itemsKey, mapRow, filterHash, maxBytes = COMPACT_LIST_MAX_BYTES, tooLargeMessage }) {
  if (rows.length === 0) {
    return {
      asOf,
      [itemsKey]: [],
      nextCursor: null,
      blockedBy: [],
    };
  }
  const compactItems = rows.map(mapRow);
  for (let count = rows.length; count >= 1; count -= 1) {
    const pageHasMore = hasMore || count < rows.length;
    const tailRow = rows[count - 1];
    const pageNextCursor = pageHasMore
      ? encodeCursor({ updatedAt: tailRow.updatedAt, id: tailRow.id ?? tailRow.runId, filterHash })
      : null;
    const data = {
      asOf,
      [itemsKey]: compactItems.slice(0, count),
      nextCursor: pageNextCursor,
      blockedBy: [],
    };
    if (Buffer.byteLength(JSON.stringify({ ok: true, data }), 'utf8') <= maxBytes) {
      return data;
    }
  }
  throw new ContractError(ERROR_CODES.TOO_LARGE, tooLargeMessage);
}

function normalizeMatchPathSet(matchPaths) {
  if (!Array.isArray(matchPaths) || matchPaths.length === 0) return null;
  const set = new Set();
  for (const raw of matchPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const decoded = decodeWorkspaceInputPath(raw.trim());
    set.add(decoded.ok ? foldPathForCompare(decoded.path) : foldPathForCompare(raw.trim()));
  }
  return set.size > 0 ? set : null;
}

function rowRootMatchesSet(rawRoot, matchSet) {
  if (!matchSet) return true;
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) return false;
  const decoded = decodeWorkspaceInputPath(rawRoot.trim());
  const folded = decoded.ok ? foldPathForCompare(decoded.path) : foldPathForCompare(rawRoot.trim());
  return matchSet.has(folded);
}

export function normalizePendingWakesArray(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (typeof item.waitId !== 'string' || !item.waitId.trim()) continue;
    if (typeof item.status !== 'string' || !item.status.trim()) continue;
    out.push({
      waitId: item.waitId.trim(),
      runId: typeof item.runId === 'string' && item.runId.trim() ? item.runId.trim() : item.waitId.trim(),
      status: item.status.trim(),
      endedAt: Number.isSafeInteger(item.endedAt) ? item.endedAt : null,
    });
  }
  return out;
}

function readNonEmptyText(val) {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

/**
 * 看板统一临时轮投影：对临时轮一律剥离顶层 threadId、binding.threadId 与派生的 codex-thread 锁键，并显式标记 ephemeral:true。
 * 供 listBoard、getBoardDetail({ runId }) 与 getBoardDetail({ caseId }) 共享单一投影规则。
 */
function sanitizeEphemeralBoardRun(run) {
  if (!run || !isEphemeralRun(run)) return run;
  const copy = { ...run, ephemeral: true };
  delete copy.threadId;
  if (typeof copy.sessionKey === 'string' && copy.sessionKey.startsWith('codex-thread:')) {
    copy.sessionKey = null;
  }
  if (isPlainObject(copy.binding)) {
    const hasThread = Object.hasOwn(copy.binding, 'threadId');
    const hasCodexSessionKey =
      typeof copy.binding.sessionKey === 'string' && copy.binding.sessionKey.startsWith('codex-thread:');
    if (hasThread || hasCodexSessionKey) {
      const sanitizedBinding = { ...copy.binding };
      delete sanitizedBinding.threadId;
      if (hasCodexSessionKey) delete sanitizedBinding.sessionKey;
      copy.binding = sanitizedBinding;
    }
  }
  return copy;
}

/**
 * 在盲审可见性过滤之后统一补齐看板字段（严禁泄漏未公开盲审的正文、预览、路径、字节数或现场链接）。
 */
function decorateBoardRun(projectedRun, { caseMeta = null, workspace = null, resolvedRunsDir = null, includeArtifactStats = false } = {}) {
  if (!projectedRun) return null;
  const runId = projectedRun.runId ?? projectedRun.id;
  const isActive = !isTerminalRunStatus(projectedRun.status);
  const isHidden = projectedRun.hidden === true || projectedRun.blindPending === true;
  const caseProjectId = caseMeta?.projectId ?? caseMeta?.project_id ?? null;
  const caseProjectRoot = caseMeta?.projectRoot ?? caseMeta?.project_root ?? null;
  const caseConversationId = caseMeta?.conversationId ?? caseMeta?.conversation_id ?? null;

  if (isHidden) {
    return {
      ...projectedRun,
      ...(caseProjectId && projectedRun.projectId === undefined ? { projectId: caseProjectId } : {}),
      ...(caseConversationId !== null && projectedRun.conversationId === undefined ? { conversationId: caseConversationId } : {}),
      canStop: isActive,
      canOpenScene: false,
      hasScene: false,
      reportTruncated: false,
      hasReport: false,
      hasDiff: false,
      reportBytes: 0,
      diffBytes: 0,
      beforeCount: 0,
      afterCount: 0,
    };
  }

  const binding = isPlainObject(projectedRun.binding) ? projectedRun.binding : {};
  const result = isPlainObject(projectedRun.result) ? projectedRun.result : {};
  const ephemeral = isEphemeralRun(projectedRun);
  const threadId = ephemeral
    ? null
    : (readNonEmptyText(binding.threadId) ?? readNonEmptyText(projectedRun.threadId));
  const explicitDirect =
    projectedRun.isolation === 'direct' ||
    projectedRun.input?.isolation === 'direct' ||
    binding.workspace?.effectiveIsolation === 'direct';
  const worktree =
    readNonEmptyText(binding.worktree) ??
    (!explicitDirect && workspace?.kind === 'worktree' ? readNonEmptyText(workspace.checkoutRoot) : null);
  const resolvedIsolation =
    readNonEmptyText(projectedRun.isolation) ??
    readNonEmptyText(binding.workspace?.effectiveIsolation) ??
    readNonEmptyText(projectedRun.input?.isolation) ??
    (!explicitDirect && (workspace?.kind === 'worktree' || worktree) ? 'worktree' : null);
  const hasScene = !ephemeral && Boolean(threadId || worktree || readNonEmptyText(workspace?.checkoutRoot) || readNonEmptyText(caseProjectRoot));
  const reportPath = readNonEmptyText(projectedRun.reportPath);
  const diffPath = readNonEmptyText(projectedRun.diffPath);
  const rawReportPreview = readNonEmptyText(projectedRun.reportPreview) ?? readNonEmptyText(projectedRun.preview);

  const hasFileChanges =
    Array.isArray(result.changed) ||
    Array.isArray(result.added) ||
    Array.isArray(result.deleted);
  const changedCount = hasFileChanges ? (Array.isArray(result.changed) ? result.changed.length : 0) : undefined;
  const addedCount = hasFileChanges ? (Array.isArray(result.added) ? result.added.length : 0) : undefined;
  const deletedCount = hasFileChanges ? (Array.isArray(result.deleted) ? result.deleted.length : 0) : undefined;

  const evidenceList = Array.isArray(result.evidence) ? result.evidence : [];
  let beforeCount = 0;
  let afterCount = 0;
  for (const ev of evidenceList) {
    if (!isPlainObject(ev)) continue;
    if (ev.kind === 'before') beforeCount += 1;
    else if (ev.kind === 'after') afterCount += 1;
  }

  let reportBytes = 0;
  let diffBytes = 0;
  if (includeArtifactStats) {
    if (reportPath) {
      try {
        const authReport = resolveAuthorizedArtifactPathForDir(resolvedRunsDir, runId, reportPath, 'report');
        reportBytes = authReport ? getFileBytesSafe(authReport) : 0;
      } catch {
        reportBytes = 0;
      }
    }
    if (reportBytes === 0 && rawReportPreview) {
      reportBytes = Buffer.byteLength(rawReportPreview, 'utf8');
    }
    if (diffPath) {
      try {
        const authDiff = resolveAuthorizedArtifactPathForDir(resolvedRunsDir, runId, diffPath, 'diff');
        diffBytes = authDiff ? getFileBytesSafe(authDiff) : 0;
      } catch {
        diffBytes = 0;
      }
    }
  } else if (rawReportPreview) {
    reportBytes = Buffer.byteLength(rawReportPreview, 'utf8');
  }

  const previewBytes = rawReportPreview ? Buffer.byteLength(rawReportPreview, 'utf8') : 0;
  const hasReport = Boolean(reportPath || rawReportPreview);
  const hasDiff = Boolean(diffPath);
  const reportTruncated = Boolean(
    result.reportTruncated === true ||
    (reportPath && (
      !rawReportPreview ||
      (includeArtifactStats ? reportBytes > previewBytes : rawReportPreview.endsWith('…'))
    )),
  );

  // 临时轮在看板列表/卡片/详情一律不暴露 threadId（复用共享投影规则同时剥离顶层与 binding.threadId）
  const baseRun = ephemeral ? sanitizeEphemeralBoardRun(projectedRun) : projectedRun;

  return {
    ...baseRun,
    ...(caseProjectId && baseRun.projectId === undefined ? { projectId: caseProjectId } : {}),
    ...(caseConversationId !== null && baseRun.conversationId === undefined ? { conversationId: caseConversationId } : {}),
    ...(ephemeral ? { ephemeral: true } : {}),
    ...(resolvedIsolation && baseRun.isolation === undefined ? { isolation: resolvedIsolation } : {}),
    ...(threadId && baseRun.threadId === undefined ? { threadId } : {}),
    ...(worktree && baseRun.worktree === undefined ? { worktree } : {}),
    ...(hasFileChanges ? { changedCount, addedCount, deletedCount } : {}),
    beforeCount,
    afterCount,
    canStop: isActive,
    hasScene,
    canOpenScene: hasScene,
    preview: readNonEmptyText(baseRun.preview) ?? rawReportPreview ?? null,
    reportPreview: rawReportPreview ?? null,
    reportTruncated,
    hasReport,
    hasDiff,
    reportBytes,
    diffBytes,
    reportPath,
    diffPath,
  };
}

/**
 * 历史数据库读取归一化：
 * 旧版 session-reuse 会将显式 ephemeral:false、指定 threadId 或升级前持久 single codex-gpt 运行写入
 * binding.sessionMode='ephemeral'，且真实驱动对持久运行省略 binding.ephemeral。
 * 在 Store 读取边界结合所属 Case 模板与配置按 resolveCodexEphemeralPolicy 校验：若策略判定非临时且
 * binding 未显式声明 ephemeral:true，则剥离历史误标的 sessionMode:'ephemeral'，保留升级前持久任务的
 * threadId / hasScene / reconcile 能力，同时不削弱真正临时运行的 sessionMode:'ephemeral' 语义。
 */
export function normalizeLegacySinglePersistentBinding(
  binding,
  { adapter = null, input = null, caseTemplate = null, caseConfig = null } = {},
) {
  if (
    adapter !== 'codex-gpt' ||
    !isPlainObject(binding) ||
    binding.sessionMode !== 'ephemeral' ||
    binding.ephemeral !== undefined
  ) {
    return binding;
  }
  const effectiveTemplate =
    caseTemplate ??
    (input?.turnContext?.stage === 'single' || input?.phase === 'single' ? 'single' : null);
  if (effectiveTemplate !== 'single') return binding;
  const policy = resolveCodexEphemeralPolicy({
    template: 'single',
    caseConfig: isPlainObject(caseConfig) ? caseConfig : {},
    adapter: 'codex-gpt',
    runInput: isPlainObject(input) ? input : {},
  });
  if (policy.ephemeral === true) return binding;
  const normalized = { ...binding };
  delete normalized.sessionMode;
  return normalized;
}

/**
 * 将 runs 行反序列化为规范对象（仅显式提取 runs 列，隔离 JOIN 附加别名）。
 */
export function hydrateRunRaw(row, caseContext = null) {
  if (!row) return null;
  const input = parseStoredJson(row.input_json, 'runs.input_json');
  const execution = parseStoredJson(row.execution_json, 'runs.execution_json');
  const rawBinding = parseStoredJson(row.binding_json, 'runs.binding_json');
  let binding = rawBinding;
  if (
    row.adapter === 'codex-gpt' &&
    isPlainObject(rawBinding) &&
    rawBinding.sessionMode === 'ephemeral' &&
    rawBinding.ephemeral === undefined
  ) {
    const caseTemplate = caseContext?.template ?? row.case_template ?? null;
    const caseConfig = caseContext?.config ??
      (row.case_config_json ? parseStoredJson(row.case_config_json, 'cases.config_json') : null);
    binding = normalizeLegacySinglePersistentBinding(rawBinding, {
      adapter: row.adapter,
      input,
      caseTemplate,
      caseConfig,
    });
  }
  const result = row.result_json ? parseStoredJson(row.result_json, 'runs.result_json') : null;
  return {
    id: row.id,
    runId: row.id,
    caseId: row.case_id,
    segment: row.segment,
    triggerPostId: row.trigger_post_id,
    memberId: row.member_id,
    workspaceId: row.workspace_id ?? null,
    adapter: row.adapter,
    purpose: row.purpose,
    access: row.access,
    instanceId: row.instance_id,
    input,
    execution,
    binding,
    sessionKey: row.session_key ?? null,
    memoryKey: row.memory_key ?? null,
    turnId: row.turn_id ?? null,
    status: row.status,
    reason: row.reason ?? null,
    sendState: row.send_state,
    activityText: row.activity_text ?? null,
    result,
    preview: typeof result?.preview === 'string' ? result.preview : null,
    reportPreview: typeof result?.reportPreview === 'string' ? result.reportPreview : null,
    reportPath: typeof result?.reportPath === 'string' ? result.reportPath : null,
    diffPath: typeof result?.diffPath === 'string' ? result.diffPath : null,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    updatedAt: row.updated_at,
    endedAt: row.ended_at ?? null,
    releasedAt: row.released_at ?? null,
  };
}

function projectMemberForViewer(member, viewer = 'external') {
  if (!isPlainObject(member) || viewer === 'internal_gather') return member;
  if (!Object.hasOwn(member, 'sessionKey') && !Object.hasOwn(member, 'memoryKey')) return member;
  const copy = { ...member };
  delete copy.sessionKey;
  delete copy.memoryKey;
  return copy;
}

/**
 * 将 cases 行反序列化为摘要对象（外部视图剥离成员排他键）。
 */
export function hydrateCaseSummary(row, { viewer = 'external' } = {}) {
  if (!row) return null;
  const config = parseStoredJson(row.config_json, 'cases.config_json');
  const membersRaw = parseStoredJson(row.members_json, 'cases.members_json');
  const returnHolds = parseStoredJson(row.return_holds_json, 'cases.return_holds_json');
  const members = Array.isArray(membersRaw)
    ? membersRaw.map((m) => projectMemberForViewer(m, viewer))
    : [];
  return {
    id: row.id,
    caseId: row.id,
    template: row.template,
    projectId: row.project_id,
    projectRoot: row.project_root,
    title: row.title,
    brief: row.brief,
    actorSubject: row.actor_subject ?? null,
    conversationId: row.conversation_id ?? null,
    config,
    members,
    state: row.state,
    reason: row.reason ?? null,
    revision: row.revision,
    segment: row.segment,
    waitId: `${row.id}.s${row.segment}`,
    remainingRuns: row.remaining_runs,
    returnHolds: isPlainObject(returnHolds) ? returnHolds : {},
    currentV: row.current_v ?? null,
    currentQ: row.current_q ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? null,
  };
}

/**
 * 装配 Cases 纯读与看板投影子域（静态语句启动预编译，有限动态 SQL 文本按实例 Map 缓存）。
 */
export function createCasesQueriesDomain(ctx, postsDomain, workspacesDomain) {
  const { db, resolvedRunsDir } = ctx;

  const stmtCaseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const stmtRunById = db.prepare(
    `SELECT r.*,
            c.template AS case_template,
            c.config_json AS case_config_json
     FROM runs r
     JOIN cases c ON c.id = r.case_id
     WHERE r.id = ?`,
  );
  const stmtBoardRunDetailById = db.prepare(
    `SELECT r.*,
            c.template AS case_template,
            c.config_json AS case_config_json,
            c.project_id AS case_project_id,
            c.project_root AS case_project_root,
            c.conversation_id AS case_conversation_id,
            c.state AS case_state,
            ${JOINED_WORKSPACE_COLUMNS_SQL}
     FROM runs r
     JOIN cases c ON c.id = r.case_id
     LEFT JOIN workspaces w ON w.id = r.workspace_id
     WHERE r.id = ?`,
  );
  const stmtRunsByCase = db.prepare('SELECT * FROM runs WHERE case_id = ? ORDER BY created_at ASC, id ASC');
  const stmtStatusRunsByCase = db.prepare(
    `SELECT id, case_id, segment, trigger_post_id, member_id, adapter, purpose, access, status, reason, send_state,
            activity_text, created_at, started_at, updated_at, ended_at, released_at
     FROM runs
     WHERE case_id = ?
       AND (status IN ('starting','running','stopping')
            OR (status = 'unknown' AND released_at IS NULL))
     ORDER BY created_at ASC, id ASC`,
  );
  const stmtLatestExitControlByCaseAndSegment = db.prepare(
    `SELECT id, segment, payload_json
     FROM posts
     WHERE case_id = ?
       AND segment = ?
       AND kind = 'control'
       AND json_extract(payload_json, '$.exit') IS NOT NULL
     ORDER BY id DESC
     LIMIT 1`,
  );
  const stmtAggregateCasesByProject = db.prepare(
    `SELECT project_id, project_root,
            COUNT(*) AS total_cases,
            SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS active_cases,
            SUM(CASE WHEN state = 'waiting' THEN 1 ELSE 0 END) AS waiting_cases,
            SUM(CASE WHEN state = 'closed' THEN 1 ELSE 0 END) AS closed_cases,
            MAX(updated_at) AS last_active_at,
            MIN(created_at) AS earliest_created_at,
            (SELECT c2.id FROM cases c2
             WHERE c2.project_id = cases.project_id AND c2.project_root = cases.project_root
             ORDER BY c2.created_at ASC, c2.id ASC LIMIT 1) AS earliest_id
     FROM cases
     GROUP BY project_id, project_root`,
  );
  const stmtAggregateRunsByProject = db.prepare(
    `SELECT c.project_id, c.project_root,
            SUM(CASE WHEN r.status IN ('starting','running','stopping') THEN 1 ELSE 0 END) AS active_runs,
            MAX(r.updated_at) AS last_run_at
     FROM runs r
     JOIN cases c ON c.id = r.case_id
     GROUP BY c.project_id, c.project_root`,
  );
  const stmtProjectWorkspaceStats = db.prepare(
    `SELECT w.owner_case_id, w.writer_run_id, w.kind, w.repo_key, w.checkout_key, w.checkout_root,
            c.project_id AS owner_project_id, c.project_root AS owner_project_root, c.state AS owner_case_state,
            r.status AS writer_run_status
     FROM workspaces w
     LEFT JOIN cases c ON c.id = w.owner_case_id
     LEFT JOIN runs r ON r.id = w.writer_run_id`,
  );
  const stmtRetentionWorkspacesFirst = db.prepare(
    `SELECT w.*,
            c.project_id AS owner_project_id,
            c.project_root AS owner_project_root,
            c.state AS owner_case_state,
            r.status AS writer_run_status,
            r.released_at AS writer_run_released_at,
            r.adapter AS writer_run_adapter
     FROM workspaces w
     LEFT JOIN cases c ON c.id = w.owner_case_id
     LEFT JOIN runs r ON r.id = w.writer_run_id
     WHERE w.kind = 'worktree'
     ORDER BY w.id ASC
     LIMIT ?`,
  );
  const stmtRetentionWorkspacesAfter = db.prepare(
    `SELECT w.*,
            c.project_id AS owner_project_id,
            c.project_root AS owner_project_root,
            c.state AS owner_case_state,
            r.status AS writer_run_status,
            r.released_at AS writer_run_released_at,
            r.adapter AS writer_run_adapter
     FROM workspaces w
     LEFT JOIN cases c ON c.id = w.owner_case_id
     LEFT JOIN runs r ON r.id = w.writer_run_id
     WHERE w.kind = 'worktree' AND w.id > ?
     ORDER BY w.id ASC
     LIMIT ?`,
  );
  const stmtCountAllActiveRuns = db.prepare(
    "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('starting','running','stopping')",
  );
  const stmtCountHealthCases = db.prepare(
    `SELECT
       SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS active_cases,
       SUM(CASE WHEN state = 'waiting' THEN 1 ELSE 0 END) AS waiting_cases
     FROM cases`,
  );
  const stmtHasActiveRuns = db.prepare(
    "SELECT 1 FROM runs WHERE status IN ('starting','running','stopping') LIMIT 1",
  );
  const stmtCasesWithPendingWakes = db.prepare(
    "SELECT id, config_json FROM cases WHERE config_json LIKE '%pendingWakes%'",
  );

  // 按 SQL 文本缓存预编译语句（仅接收有限固定谓词片段与按 50 分块的 IN 占位符，参数值恒走绑定，键空间严格有界）
  const dynamicStmtCache = new Map();
  function getCachedQueryStmt(sql) {
    let stmt = dynamicStmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      dynamicStmtCache.set(sql, stmt);
    }
    return stmt;
  }

  function loadExitControlsByCase(caseIds) {
    const out = new Map();
    if (caseIds.length === 0) return out;
    for (let i = 0; i < caseIds.length; i += ACTIVE_COUNT_CHUNK_SIZE) {
      const chunk = caseIds.slice(i, i + ACTIVE_COUNT_CHUNK_SIZE);
      const placeholders = Array(chunk.length).fill('?').join(',');
      const sql = `SELECT p.case_id, p.id, p.segment, p.payload_json
                   FROM posts p
                   JOIN cases c ON c.id = p.case_id
                   WHERE p.case_id IN (${placeholders})
                     AND p.segment = c.segment
                     AND p.kind = 'control'
                     AND json_extract(p.payload_json, '$.exit') IS NOT NULL
                   ORDER BY p.id DESC`;
      const rows = getCachedQueryStmt(sql).all(...chunk);
      for (const row of rows) {
        if (!out.has(row.case_id)) {
          out.set(row.case_id, row);
        }
      }
    }
    return out;
  }

  function loadLegacyBroadcastRepliesByCase(rows, exitControlMap) {
    const out = new Map();
    const solicitIdToCaseIds = new Map();
    for (const row of rows) {
      if (row.state === 'running') continue;
      if (exitControlMap.get(row.id)) continue;
      if (row.reason !== 'review_completed') continue;
      const qId = row.current_q;
      if (!Number.isSafeInteger(qId) || qId < 1) continue;
      let list = solicitIdToCaseIds.get(qId);
      if (!list) {
        list = [];
        solicitIdToCaseIds.set(qId, list);
      }
      list.push(row.id);
    }
    const solicitIds = [...solicitIdToCaseIds.keys()];
    for (let i = 0; i < solicitIds.length; i += ACTIVE_COUNT_CHUNK_SIZE) {
      const chunk = solicitIds.slice(i, i + ACTIVE_COUNT_CHUNK_SIZE);
      const placeholders = Array(chunk.length).fill('?').join(',');
      const sql = `SELECT case_id, ref_post_id, payload_json
                   FROM posts
                   WHERE kind = 'broadcast'
                     AND ref_post_id IN (${placeholders})`;
      const bcRows = getCachedQueryStmt(sql).all(...chunk);
      for (const bcRow of bcRows) {
        const owners = solicitIdToCaseIds.get(bcRow.ref_post_id);
        if (!owners || !owners.includes(bcRow.case_id)) continue;
        const payload = parseStoredJson(bcRow.payload_json, 'posts.payload_json');
        if (Array.isArray(payload?.replies)) {
          out.set(bcRow.case_id, payload.replies);
        }
      }
    }
    return out;
  }

  function buildCaseExitEnvelope({
    summary,
    exitControlRow = null,
    activeRunCount = 0,
    unresolvedRunIds = [],
    blindCtx,
    blockingBlind,
    broadcastReplies = null,
  }) {
    if (summary.state === 'running') {
      return null;
    }
    let resolvedConsultBlind = typeof summary.config?.independentReview === 'boolean'
      ? summary.config.independentReview
      : undefined;
    if (exitControlRow) {
      const payload = parseStoredJson(exitControlRow.payload_json, 'posts.payload_json');
      if (isPlainObject(payload?.exit)) {
        if (summary.template === 'consult') {
          const anchor = isPlainObject(payload.exit.anchor) ? payload.exit.anchor : null;
          let solicitId =
            Number.isSafeInteger(anchor?.solicitPostId) && anchor.solicitPostId >= 1
              ? anchor.solicitPostId
              : null;
          if (
            solicitId === null &&
            Number.isSafeInteger(anchor?.broadcastPostId) &&
            anchor.broadcastPostId >= 1
          ) {
            const bcPost = postsDomain.internal.getPostRawById(anchor.broadcastPostId);
            if (bcPost && bcPost.caseId === summary.id && Number.isSafeInteger(bcPost.refPostId) && bcPost.refPostId >= 1) {
              solicitId = bcPost.refPostId;
            }
          }
          if (solicitId === null && Number.isSafeInteger(summary.currentQ) && summary.currentQ >= 1) {
            solicitId = summary.currentQ;
          }
          if (solicitId !== null) {
            const qPost = postsDomain.internal.getPostRawById(solicitId);
            if (qPost && qPost.caseId === summary.id && qPost.kind === 'solicit') {
              resolvedConsultBlind = qPost.payload?.independentReview === true;
            }
          }
        }
        const runtimeState = {
          segment: summary.segment,
          revision: summary.revision,
          activeRunCount,
          unresolvedRunIds,
          template: summary.template,
          blindReviewPending: blindCtx.hasActiveBlindReview,
          readyToPublish: blockingBlind.state === 'ready_to_publish',
          blindGatherPending: blockingBlind.blocked,
          ...(resolvedConsultBlind !== undefined ? { blind: resolvedConsultBlind } : {}),
        };
        return projectExitEnvelope(payload.exit, runtimeState);
      }
    }
    return projectLegacyExitEnvelope({
      ...summary,
      activeRunCount,
      unresolvedRunIds,
      blindReviewPending: blindCtx.hasActiveBlindReview,
      ...(Array.isArray(broadcastReplies) ? { broadcastReplies } : {}),
    });
  }

  function getCaseImpl(caseId, { afterPostId = 0, limit = 100, viewer = 'external', includeRuns = true } = {}) {
    const row = stmtCaseById.get(caseId);
    if (!row) return null;
    const summary = hydrateCaseSummary(row, { viewer });
    const vis = loadCaseVisibilityContext(db, caseId);
    const { blindCtx, blockingBlind, activeRunCount, unresolvedRunIds } = vis;
    const rawPosts = postsDomain.internal.listPostsByCaseRaw(caseId, { afterPostId, limit });
    const posts = viewer === 'internal_gather'
      ? rawPosts
      : rawPosts.map((p) => projectPostForVisibility(p, blindCtx, { viewer }));
    const runs = includeRuns
      ? stmtRunsByCase.all(caseId).map((r) =>
          projectRunForVisibility(
            hydrateRunRaw(r, { template: summary.template, config: summary.config }),
            blindCtx,
            { viewer },
          ),
        )
      : [];
    const workspaces = workspacesDomain.internal.listWorkspacesByOwner(caseId);
    const exitControlRow = summary.state === 'running'
      ? null
      : stmtLatestExitControlByCaseAndSegment.get(caseId, summary.segment) ?? null;
    const exitControlMap = exitControlRow ? new Map([[caseId, exitControlRow]]) : new Map();
    const broadcastReplies = loadLegacyBroadcastRepliesByCase([row], exitControlMap).get(caseId) ?? null;
    const exit = buildCaseExitEnvelope({
      summary,
      exitControlRow,
      activeRunCount,
      unresolvedRunIds,
      blindCtx,
      blockingBlind,
      broadcastReplies,
    });
    return {
      ...summary,
      posts,
      runs,
      workspaces,
      blindReviewPending: blindCtx.hasActiveBlindReview,
      blockingBlind,
      unresolvedRunIds,
      exit,
      activeRunCount,
    };
  }

  function queryKeysetRows({
    baseSql,
    where,
    params,
    cursor = null,
    filterHash,
    cursorMismatchMessage = '分页游标与当前筛选条件不匹配。',
    limit = 30,
    matchSet = null,
    getRowRoot = null,
    orderPrefix = '',
  }) {
    const safeLimit = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 50) : 30;
    let pageCursor = null;
    if (cursor) {
      const cur = decodeCursor(cursor);
      if (cur.filterHash !== filterHash) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, cursorMismatchMessage);
      }
      pageCursor = cur;
    }
    const pageRows = [];
    let hasMore = false;
    const batchSize = matchSet ? Math.max(safeLimit + 1, 64) : safeLimit + 1;
    while (pageRows.length <= safeLimit) {
      const w = pageCursor
        ? [...where, `(${orderPrefix}updated_at < ? OR (${orderPrefix}updated_at = ? AND ${orderPrefix}id > ?))`]
        : where;
      const p = pageCursor
        ? [...params, pageCursor.updatedAt, pageCursor.updatedAt, pageCursor.id]
        : params;
      const sql = `${baseSql} WHERE ${w.join(' AND ')} ORDER BY ${orderPrefix}updated_at DESC, ${orderPrefix}id ASC LIMIT ?`;
      const batch = getCachedQueryStmt(sql).all(...p, batchSize);
      if (batch.length === 0) break;
      for (const row of batch) {
        if (matchSet && getRowRoot && !rowRootMatchesSet(getRowRoot(row), matchSet)) continue;
        if (pageRows.length === safeLimit) {
          hasMore = true;
          break;
        }
        pageRows.push(row);
      }
      if (hasMore || batch.length < batchSize) break;
      const tail = batch[batch.length - 1];
      pageCursor = { updatedAt: tail.updated_at, id: tail.id };
    }
    return { pageRows, hasMore };
  }

  function hydrateCasePage(pageRows, { viewer, visCtxMap, exitControlMap }) {
    const legacyRepliesMap = loadLegacyBroadcastRepliesByCase(pageRows, exitControlMap);
    return pageRows.map((row) => {
      const summary = hydrateCaseSummary(row, { viewer });
      const vis = visCtxMap.get(row.id);
      const exit = buildCaseExitEnvelope({
        summary,
        exitControlRow: exitControlMap.get(row.id) ?? null,
        activeRunCount: vis.activeRunCount,
        unresolvedRunIds: vis.unresolvedRunIds,
        blindCtx: vis.blindCtx,
        blockingBlind: vis.blockingBlind,
        broadcastReplies: legacyRepliesMap.get(row.id) ?? null,
      });
      return {
        ...summary,
        blindReviewPending: vis.blindCtx.hasActiveBlindReview,
        blockingBlind: vis.blockingBlind,
        unresolvedRunIds: vis.unresolvedRunIds,
        exit,
        activeRunCount: vis.activeRunCount,
      };
    });
  }

  function readArtifactImpl({ runId = null, postId = null, kind = 'report', offset = 0, limit = 4096, viewer = 'external', skipRunNotFoundPrefix = false } = {}) {
    const hasRun = typeof runId === 'string' && runId.trim().length > 0;
    const hasPost = Number.isSafeInteger(postId) && postId >= 1;
    if (hasRun === hasPost) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'readArtifact 必须且仅能指定 runId 或 postId 其一。');
    }
    if (kind !== 'report' && kind !== 'diff') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `readArtifact.kind 取值非法：${String(kind)}`);
    }
    const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
    const safeLimit = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 65536) : 4096;

    if (hasPost) {
      const post = postsDomain.internal.getPostRawById(postId);
      if (!post) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到帖 #${postId}`);
      }
      const blindCtx = loadBlindVisibilityContext(db, post.caseId);
      if (viewer !== 'internal_gather') {
        const projected = projectPostForVisibility(post, blindCtx, { viewer });
        if (projected?.blindPending) {
          return makeBlindArtifactBlockedResult({ kind, postId: post.id, status: 'blind_pending' });
        }
      }
      const targetPath = kind === 'report' ? post.payload?.reportPath : post.payload?.diffPath;
      if (typeof targetPath === 'string' && targetPath.trim() && post.sourceRunId) {
        const authorized = resolveAuthorizedArtifactPathForDir(resolvedRunsDir, post.sourceRunId, targetPath, kind);
        if (authorized) {
          const slice = readUtf8Slice(authorized, safeOffset, safeLimit);
          return { kind, postId: post.id, hidden: false, blindPending: false, ...slice };
        }
      }
      if (kind === 'diff') {
        return {
          kind,
          postId: post.id,
          hidden: false,
          blindPending: false,
          offset: safeOffset,
          nextOffset: null,
          totalBytes: 0,
          hasMore: false,
          content: '',
        };
      }
      const inlineText = post.payload?.body ?? post.payload?.text ?? post.payload?.content ?? '';
      const slice = readStringUtf8Slice(inlineText, safeOffset, safeLimit);
      return { kind, postId: post.id, hidden: false, blindPending: false, ...slice };
    }

    const runRow = stmtRunById.get(runId.trim());
    if (!runRow) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        skipRunNotFoundPrefix ? `运行记录不存在：${runId}` : `未找到运行：${runId}`,
      );
    }
    const blindCtx = loadBlindVisibilityContext(db, runRow.case_id);
    if (viewer !== 'internal_gather') {
      const projected = projectRunForVisibility(hydrateRunRaw(runRow), blindCtx, { viewer });
      if (projected?.blindPending) {
        return makeBlindArtifactBlockedResult({ kind, runId: runRow.id, status: runRow.status });
      }
    }
    const result = runRow.result_json ? parseStoredJson(runRow.result_json, 'runs.result_json') : {};
    const targetPath = kind === 'report' ? result.reportPath : result.diffPath;
    const authorized = resolveAuthorizedArtifactPathForDir(resolvedRunsDir, runRow.id, targetPath, kind);
    if (!authorized) {
      return {
        kind,
        runId: runRow.id,
        hidden: false,
        blindPending: false,
        offset: safeOffset,
        nextOffset: null,
        totalBytes: 0,
        hasMore: false,
        content: '',
      };
    }
    const slice = readUtf8Slice(authorized, safeOffset, safeLimit);
    return { kind, runId: runRow.id, hidden: false, blindPending: false, ...slice };
  }

  function aggregateCaseAndRunHistory() {
    const caseRows = stmtAggregateCasesByProject.all();
    const runRows = stmtAggregateRunsByProject.all();
    const runMap = new Map();
    for (const rc of runRows) {
      runMap.set(`${rc.project_id}\0${rc.project_root}`, rc);
    }
    return caseRows.map((r) => {
      const key = `${r.project_id}\0${r.project_root}`;
      const rc = runMap.get(key);
      const caseTs = Number.isSafeInteger(r.last_active_at) ? r.last_active_at : null;
      const runTs = Number.isSafeInteger(rc?.last_run_at) ? rc.last_run_at : null;
      return {
        key,
        projectId: r.project_id,
        projectRoot: r.project_root,
        totalCases: Number(r.total_cases || 0),
        activeCases: Number(r.active_cases || 0),
        waitingCases: Number(r.waiting_cases || 0),
        closedCases: Number(r.closed_cases || 0),
        activeRuns: Number(rc?.active_runs || 0),
        caseLastActiveAt: caseTs,
        lastActiveAt: caseTs === null ? runTs : runTs === null ? caseTs : Math.max(caseTs, runTs),
        earliestCreatedAt: Number.isSafeInteger(r.earliest_created_at) ? r.earliest_created_at : null,
        earliestId: typeof r.earliest_id === 'string' ? r.earliest_id : '',
      };
    });
  }

  return {
    internal: {
      getCaseImpl,
      readArtifactImpl,
      buildCaseExitEnvelope,
      loadLegacyBroadcastRepliesByCase,
      getLatestExitControlRow: (caseId, segment) => stmtLatestExitControlByCaseAndSegment.get(caseId, segment) ?? null,
    },

    methods: {
      getCase(caseId, options = undefined) {
        ctx.assertOpen();
        return getCaseImpl(caseId, options);
      },

      getCaseStatus(caseId) {
        ctx.assertOpen();
        const row = stmtCaseById.get(caseId);
        if (!row) return null;
        const summary = hydrateCaseSummary(row, { viewer: 'external' });
        const runtimeRuns = stmtStatusRunsByCase.all(caseId);
        const { blindCtx, blockingBlind, activeRunCount, unresolvedRunIds } =
          loadCaseStatusVisibilityContext(db, caseId, runtimeRuns);
        const exitControlRow = summary.state === 'running'
          ? null
          : stmtLatestExitControlByCaseAndSegment.get(caseId, summary.segment) ?? null;
        const exitControlMap = exitControlRow ? new Map([[caseId, exitControlRow]]) : new Map();
        const broadcastReplies = loadLegacyBroadcastRepliesByCase([row], exitControlMap).get(caseId) ?? null;
        const exit = buildCaseExitEnvelope({
          summary,
          exitControlRow,
          activeRunCount,
          unresolvedRunIds,
          blindCtx,
          blockingBlind,
          broadcastReplies,
        });
        const runs = runtimeRuns
          .filter(
            (r) =>
              (r.segment === summary.segment && isActiveRunStatus(r.status)) ||
              isUnresolvedUnknownRun(r),
          )
          .map((r) => {
          const isHidden = blindCtx.hiddenRunIds.has(r.id);
          return {
            id: r.id,
            runId: r.id,
            caseId: r.case_id,
            segment: r.segment,
            memberId: r.member_id,
            adapter: r.adapter,
            purpose: r.purpose,
            access: r.access,
            status: r.status,
            reason: isHidden ? null : (r.reason ?? null),
            sendState: r.send_state,
            activityText: isHidden ? null : (r.activity_text ?? null),
            ...(isHidden ? { blindPending: true, hidden: true } : {}),
            createdAt: r.created_at,
            startedAt: r.started_at ?? null,
            updatedAt: r.updated_at,
            endedAt: r.ended_at ?? null,
            releasedAt: r.released_at ?? null,
          };
        });
        return {
          ...summary,
          runs,
          blindReviewPending: blindCtx.hasActiveBlindReview,
          blockingBlind,
          unresolvedRunIds,
          exit,
          activeRunCount,
        };
      },

      getRun(runId, { viewer = 'external' } = {}) {
        ctx.assertOpen();
        const row = stmtRunById.get(runId);
        if (!row) return null;
        const blindCtx = loadBlindVisibilityContext(db, row.case_id);
        return projectRunForVisibility(hydrateRunRaw(row), blindCtx, { viewer });
      },

      getRequest(requestId, { viewer = 'external' } = {}) {
        ctx.assertOpen();
        const post = postsDomain.methods.lookupControlByRequestId(requestId);
        if (!post) return null;
        const blindCtx = loadBlindVisibilityContext(db, post.caseId);
        return {
          requestId: post.requestId,
          caseId: post.caseId,
          segment: post.segment,
          receipt: post.receipt,
          createdAt: post.createdAt,
          post: projectPostForVisibility(post, blindCtx, { viewer }),
        };
      },

      listCases({ projectId = null, workspaceMatchPaths = null, state = null, template = null, conversationId = null, limit = 30, cursor = null, viewer = 'external', projection = 'full', maxBytes = COMPACT_LIST_MAX_BYTES } = {}) {
        ctx.assertOpen();
        const matchSet = normalizeMatchPathSet(workspaceMatchPaths);
        const filterHash = computeFilterHash({
          projectId,
          workspaceMatchPaths: matchSet ? [...matchSet].sort() : null,
          state,
          template,
          conversationId,
        });
        const where = ['1=1'];
        const params = [];
        if (projectId && !matchSet) {
          where.push('project_id = ?');
          params.push(projectId);
        }
        if (state) {
          where.push('state = ?');
          params.push(state);
        }
        if (template) {
          where.push('template = ?');
          params.push(template);
        }
        if (conversationId) {
          where.push('conversation_id = ?');
          params.push(conversationId);
        }
        const { pageRows, hasMore } = queryKeysetRows({
          baseSql: 'SELECT * FROM cases',
          where,
          params,
          cursor,
          filterHash,
          limit,
          matchSet,
          getRowRoot: (row) => row.project_root,
        });
        const caseIds = pageRows.map((row) => row.id);
        const visCtxMap = loadCaseVisibilityContextMap(db, caseIds);
        const nonRunningCaseIds = pageRows.filter((row) => row.state !== 'running').map((row) => row.id);
        const exitControlMap = loadExitControlsByCase(nonRunningCaseIds);
        const cases = hydrateCasePage(pageRows, { viewer, visCtxMap, exitControlMap });
        if (projection === 'compact') {
          return packCompactRows({
            asOf: ctx.clock(),
            rows: cases,
            hasMore,
            itemsKey: 'cases',
            mapRow: projectCompactCase,
            filterHash,
            maxBytes,
            tooLargeMessage: '单条委托摘要超出紧凑列表 6144 B 预算，请改用 view=case_detail 或 projection=full。',
          });
        }
        const tail = pageRows.at(-1);
        return {
          cases,
          nextCursor: hasMore && tail ? encodeCursor({ updatedAt: tail.updated_at, id: tail.id, filterHash }) : null,
        };
      },

      listRuns({ caseId = null, projectId = null, workspaceMatchPaths = null, conversationId = null, threadId = null, status = null, purpose = null, adapter = null, limit = 30, cursor = null, viewer = 'external', projection = 'full', maxBytes = COMPACT_LIST_MAX_BYTES } = {}) {
        ctx.assertOpen();
        const matchSet = normalizeMatchPathSet(workspaceMatchPaths);
        const filterHash = computeFilterHash({
          caseId,
          projectId,
          workspaceMatchPaths: matchSet ? [...matchSet].sort() : null,
          conversationId,
          threadId,
          status,
          purpose,
          adapter,
        });
        const where = ['1=1'];
        const params = [];
        if (caseId) {
          where.push('r.case_id = ?');
          params.push(caseId);
        }
        if (projectId && !matchSet) {
          where.push('c.project_id = ?');
          params.push(projectId);
        }
        if (conversationId) {
          where.push('c.conversation_id = ?');
          params.push(conversationId);
        }
        if (threadId) {
          where.push("json_extract(r.binding_json, '$.threadId') = ?");
          params.push(threadId);
        }
        if (status) {
          where.push('r.status = ?');
          params.push(status);
        }
        if (purpose) {
          where.push('r.purpose = ?');
          params.push(purpose);
        }
        if (adapter) {
          where.push('r.adapter = ?');
          params.push(adapter);
        }
        const { pageRows, hasMore } = queryKeysetRows({
          baseSql: `SELECT r.*,
                           c.template AS case_template,
                           c.config_json AS case_config_json,
                           c.project_root AS case_project_root
                    FROM runs r
                    JOIN cases c ON c.id = r.case_id`,
          where,
          params,
          cursor,
          filterHash,
          limit,
          matchSet,
          getRowRoot: (row) => row.case_project_root,
          orderPrefix: 'r.',
        });
        const blindCtxMap = loadBlindVisibilityContextMap(
          db,
          pageRows.map((row) => row.case_id),
        );
        const runs = pageRows.map((row) =>
          projectRunForVisibility(hydrateRunRaw(row), blindCtxMap.get(row.case_id), { viewer }),
        );
        if (projection === 'compact') {
          return packCompactRows({
            asOf: ctx.clock(),
            rows: runs,
            hasMore,
            itemsKey: 'runs',
            mapRow: projectCompactRun,
            filterHash,
            maxBytes,
            tooLargeMessage: '单条运行摘要超出紧凑列表 6144 B 预算，请改用 view=detail 或 projection=full。',
          });
        }
        const tail = pageRows.at(-1);
        return {
          runs,
          nextCursor: hasMore && tail ? encodeCursor({ updatedAt: tail.updated_at, id: tail.id, filterHash }) : null,
        };
      },

      listBoard({
        scope = 'all',
        conversationId = null,
        projectId = null,
        workspaceMatchPaths = null,
        adapter = null,
        threadId = null,
        status = null,
        cursor = null,
        casesCursor = null,
        limit = 30,
        viewer = 'external',
      } = {}) {
        ctx.assertOpen();
        const effectiveConvId = scope === 'conversation' ? conversationId : null;
        const runStatus = status && RUN_STATUS_SET.has(status) ? status : null;
        const caseState = status && CASE_STATE_SET.has(status) ? status : null;
        const matchSet = normalizeMatchPathSet(workspaceMatchPaths);
        const sortedMatchPaths = matchSet ? [...matchSet].sort() : null;

        const runsFilterHash = computeFilterHash({
          board: true,
          scope,
          conversationId: effectiveConvId,
          projectId,
          workspaceMatchPaths: sortedMatchPaths,
          adapter,
          threadId,
          status: runStatus,
        });
        const runWhere = ['1=1'];
        const runParams = [];
        if (projectId && !matchSet) {
          runWhere.push('c.project_id = ?');
          runParams.push(projectId);
        }
        if (effectiveConvId) {
          runWhere.push('c.conversation_id = ?');
          runParams.push(effectiveConvId);
        }
        if (adapter) {
          runWhere.push('r.adapter = ?');
          runParams.push(adapter);
        }
        if (threadId) {
          runWhere.push("json_extract(r.binding_json, '$.threadId') = ?");
          runParams.push(threadId);
        }
        if (runStatus) {
          runWhere.push('r.status = ?');
          runParams.push(runStatus);
        }
        const runsRes = queryKeysetRows({
          baseSql: `SELECT r.*,
                           c.template AS case_template,
                           c.config_json AS case_config_json,
                           c.project_id AS case_project_id,
                           c.project_root AS case_project_root,
                           c.conversation_id AS case_conversation_id,
                           ${JOINED_WORKSPACE_COLUMNS_SQL}
                    FROM runs r
                    JOIN cases c ON c.id = r.case_id
                    LEFT JOIN workspaces w ON w.id = r.workspace_id`,
          where: runWhere,
          params: runParams,
          cursor,
          filterHash: runsFilterHash,
          limit,
          matchSet,
          getRowRoot: (row) => row.case_project_root,
          orderPrefix: 'r.',
        });

        const casesFilterHash = computeFilterHash({
          boardCases: true,
          scope,
          conversationId: effectiveConvId,
          projectId,
          workspaceMatchPaths: sortedMatchPaths,
          state: caseState,
        });
        const caseWhere = ['1=1'];
        const caseParams = [];
        if (projectId && !matchSet) {
          caseWhere.push('project_id = ?');
          caseParams.push(projectId);
        }
        if (effectiveConvId) {
          caseWhere.push('conversation_id = ?');
          caseParams.push(effectiveConvId);
        }
        if (caseState) {
          caseWhere.push('state = ?');
          caseParams.push(caseState);
        }
        const casesRes = queryKeysetRows({
          baseSql: 'SELECT * FROM cases',
          where: caseWhere,
          params: caseParams,
          cursor: casesCursor,
          filterHash: casesFilterHash,
          cursorMismatchMessage: '委托分页游标与当前筛选条件不匹配。',
          limit,
          matchSet,
          getRowRoot: (row) => row.project_root,
        });

        // 页级一次性批量加载 runs + cases 合并的可见性快照（含盲审屏蔽、blockingBlind、activeRunCount 与 unresolvedRunIds）
        const pageCaseIds = casesRes.pageRows.map((row) => row.id);
        const visCtxMap = loadCaseVisibilityContextMap(
          db,
          runsRes.pageRows.map((row) => row.case_id).concat(pageCaseIds),
        );
        const nonRunningCaseIds = casesRes.pageRows.filter((row) => row.state !== 'running').map((row) => row.id);
        const exitControlMap = loadExitControlsByCase(nonRunningCaseIds);

        const runs = runsRes.pageRows.map((row) => {
          const projected = projectRunForVisibility(hydrateRunRaw(row), visCtxMap.get(row.case_id).blindCtx, { viewer });
          const ws = hydrateJoinedWorkspace(row);
          return decorateBoardRun(projected, {
            caseMeta: {
              projectId: row.case_project_id,
              projectRoot: row.case_project_root,
              conversationId: row.case_conversation_id,
            },
            workspace: ws,
            resolvedRunsDir,
            includeArtifactStats: false,
          });
        });
        const runTail = runsRes.pageRows.at(-1);

        const cases = hydrateCasePage(casesRes.pageRows, { viewer, visCtxMap, exitControlMap });
        const caseTail = casesRes.pageRows.at(-1);

        return {
          asOf: ctx.clock(),
          runs,
          cases,
          nextCursor: runsRes.hasMore && runTail ? encodeCursor({ updatedAt: runTail.updated_at, id: runTail.id, filterHash: runsFilterHash }) : null,
          casesNextCursor: casesRes.hasMore && caseTail ? encodeCursor({ updatedAt: caseTail.updated_at, id: caseTail.id, filterHash: casesFilterHash }) : null,
          blockedBy: [],
        };
      },

      getBoardDetail({
        runId = null,
        caseId = null,
        artifactKind = null,
        offset = 0,
        limit = 24576,
        afterPostId = 0,
        postLimit = 100,
        viewer = 'external',
      } = {}) {
        ctx.assertOpen();
        if (caseId) {
          const detail = getCaseImpl(caseId, { afterPostId, limit: postLimit, viewer });
          if (!detail) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `委托记录不存在：${caseId}`);
          }
          if (viewer !== 'internal_gather' && Array.isArray(detail.runs)) {
            return {
              ...detail,
              runs: detail.runs.map(sanitizeEphemeralBoardRun),
            };
          }
          return detail;
        }
        if (!runId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'getBoardDetail 必须指定 runId 或 caseId。');
        }
        if (artifactKind) {
          return readArtifactImpl({
            runId,
            kind: artifactKind,
            offset,
            limit,
            viewer,
            skipRunNotFoundPrefix: true,
          });
        }
        const row = stmtBoardRunDetailById.get(runId);
        if (!row) {
          throw new ContractError(ERROR_CODES.NOT_FOUND, `运行记录不存在：${runId}`);
        }
        const blindCtx = loadBlindVisibilityContext(db, row.case_id);
        const projectedRun = projectRunForVisibility(hydrateRunRaw(row), blindCtx, { viewer });
        const ws = hydrateJoinedWorkspace(row);
        const decorated = decorateBoardRun(projectedRun, {
          caseMeta: {
            projectId: row.case_project_id,
            projectRoot: row.case_project_root,
            conversationId: row.case_conversation_id,
          },
          workspace: ws,
          resolvedRunsDir,
          includeArtifactStats: true,
        });
        return {
          ...decorated,
          projectId: row.case_project_id ?? null,
          projectRoot: row.case_project_root ?? null,
          caseState: row.case_state ?? null,
          workspace: ws,
        };
      },

      listProjects({ projectPath = null } = {}) {
        ctx.assertOpen();
        const history = aggregateCaseAndRunHistory().sort((a, b) => {
          const ta = a.caseLastActiveAt ?? -1;
          const tb = b.caseLastActiveAt ?? -1;
          if (ta !== tb) return tb - ta;
          return a.projectId.localeCompare(b.projectId);
        });

        const wsRows = stmtProjectWorkspaceStats.all();
        const wsStatsByKey = new Map();
        for (const w of wsRows) {
          const key = w.owner_project_id && w.owner_project_root
            ? `${w.owner_project_id}\0${w.owner_project_root}`
            : null;
          if (!key) continue;
          let acc = wsStatsByKey.get(key);
          if (!acc) {
            acc = {
              worktreeCount: 0,
              activeWorktreeCount: 0,
              occupiedWorktreeCount: 0,
              repoKey: null,
              checkoutKey: null,
            };
            wsStatsByKey.set(key, acc);
          }
          if (w.kind === 'worktree') {
            acc.worktreeCount += 1;
            if (w.writer_run_id && isActiveRunStatus(w.writer_run_status)) acc.activeWorktreeCount += 1;
            if (w.owner_case_id && w.owner_case_state !== 'closed') acc.occupiedWorktreeCount += 1;
          }
          if (!acc.repoKey && w.repo_key) acc.repoKey = w.repo_key;
          if (!acc.checkoutKey && w.checkout_key) acc.checkoutKey = w.checkout_key;
        }

        const focusSet = projectPath ? normalizeMatchPathSet([projectPath]) : null;
        return {
          projects: history.map((h) => {
            const wsStat = wsStatsByKey.get(h.key) ?? {
              worktreeCount: 0,
              activeWorktreeCount: 0,
              occupiedWorktreeCount: 0,
              repoKey: null,
              checkoutKey: null,
            };
            return {
              projectId: h.projectId,
              projectRoot: h.projectRoot,
              totalCases: h.totalCases,
              runningCases: h.activeCases,
              waitingCases: h.waitingCases,
              closedCases: h.closedCases,
              activeRunCount: h.activeRuns,
              activeCaseCount: h.activeCases,
              waitingCaseCount: h.waitingCases,
              worktreeCount: wsStat.worktreeCount,
              activeWorktreeCount: wsStat.activeWorktreeCount,
              occupiedWorktreeCount: wsStat.occupiedWorktreeCount,
              repoKey: wsStat.repoKey,
              checkoutKey: wsStat.checkoutKey,
              lastActiveAt: h.caseLastActiveAt,
              ...(focusSet ? { isFocused: rowRootMatchesSet(h.projectRoot, focusSet) } : {}),
            };
          }),
        };
      },

      listWorkspaceHistory() {
        ctx.assertOpen();
        return aggregateCaseAndRunHistory().map((h) => ({
          projectId: h.projectId,
          projectRoot: h.projectRoot,
          activeRuns: h.activeRuns,
          activeCases: h.activeCases,
          waitingCases: h.waitingCases,
          lastActiveAt: h.lastActiveAt,
          earliestCreatedAt: h.earliestCreatedAt,
          earliestId: h.earliestId,
        }));
      },

      listWorkspacesForRetention({ limit = 100, cursor = null } = {}) {
        ctx.assertOpen();
        const safeLimit = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 500) : 100;
        const rows = cursor
          ? stmtRetentionWorkspacesAfter.all(String(cursor), safeLimit + 1)
          : stmtRetentionWorkspacesFirst.all(safeLimit + 1);
        const hasMore = rows.length > safeLimit;
        const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
        const items = pageRows.map((row) => ({
          workspaceId: row.id,
          checkoutKey: row.checkout_key,
          checkoutRoot: row.checkout_root,
          repoKey: row.repo_key ?? null,
          kind: row.kind,
          baseCommit: row.base_commit ?? null,
          ownerCaseId: row.owner_case_id ?? null,
          ownerCaseState: row.owner_case_state ?? null,
          ownerProjectId: row.owner_project_id ?? null,
          ownerProjectRoot: row.owner_project_root ?? null,
          writerRunId: row.writer_run_id ?? null,
          writerRunStatus: row.writer_run_status ?? null,
          writerRunReleasedAt: row.writer_run_released_at ?? null,
          writerRunAdapter: row.writer_run_adapter ?? null,
          lifecycle: row.lifecycle_json ? parseStoredJson(row.lifecycle_json, 'workspaces.lifecycle_json') : null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }));
        const tail = pageRows.at(-1);
        return {
          items,
          nextCursor: hasMore && tail ? tail.id : null,
        };
      },

      getHealthCounts() {
        ctx.assertOpen();
        const activeRuns = Number(stmtCountAllActiveRuns.get()?.cnt || 0);
        const caseRow = stmtCountHealthCases.get();
        return {
          activeRuns,
          activeCases: Number(caseRow?.active_cases || 0),
          waitingCases: Number(caseRow?.waiting_cases || 0),
        };
      },

      hasActiveRuns() {
        ctx.assertOpen();
        return Boolean(stmtHasActiveRuns.get());
      },

      listPendingWakes() {
        ctx.assertOpen();
        const rows = stmtCasesWithPendingWakes.all();
        const out = [];
        for (const row of rows) {
          const cfg = parseStoredJson(row.config_json, 'cases.config_json');
          for (const w of normalizePendingWakesArray(cfg?.pendingWakes)) {
            out.push({
              caseId: row.id,
              ...w,
            });
          }
        }
        return out;
      },

      readArtifact(args = {}) {
        ctx.assertOpen();
        return readArtifactImpl(args);
      },
    },
  };
}
