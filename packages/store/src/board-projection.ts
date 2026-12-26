// packages/store/src/board-projection.ts — 看板 Run/Case 投影与盲审+临时线程双重遮罩

import fs from 'node:fs';
import path from 'node:path';
import {
  isTerminalRunStatus,
  type BoardCaseExitProjection,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
  type BoardWorkspaceProjection,
  type CaseState,
  type CaseTemplate,
  type RunAccess,
  type RunStatus,
  type SendState,
  type WorktreeRetentionItem,
  type WorktreeRetentionState,
} from '@ovsr/protocol';
import { foldPathKey, isWithinRootWin, realpathSafe } from '@ovsr/platform';
import {
  readAuthorizedFileSize,
  resolveAuthorizedArtifactPath,
} from './board-artifact.ts';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveCaseExitEnvelope } from './queries.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import { CODEX_THREAD_KEY_PREFIX } from './session-keys.ts';
import {
  BLIND_HIDDEN_ACTIVITY_TEXT,
  BLIND_VISIBILITY_REASON,
  buildBlindVisibilityContext,
  type BlindVisibilityContext,
  type VisibilityViewer,
} from './visibility.ts';

export {
  BOARD_ARTIFACT_DEFAULT_LIMIT,
  BOARD_ARTIFACT_MAX_LIMIT,
  BOARD_ARTIFACT_MIN_LIMIT,
  queryBoardArtifactSliceRead,
  resolveAuthorizedArtifactPath,
} from './board-artifact.ts';

export type WorktreeRetentionVerifier = (input: {
  readonly runId: string;
  readonly adapter: string;
  readonly worktreePath: string;
  readonly workspace: BoardWorkspaceProjection | null;
}) => WorktreeRetentionItem;

export function mapBoardWorkspaceRow(row: Record<string, unknown>): BoardWorkspaceProjection {
  return {
    id: String(row['id']),
    checkoutKey: String(row['checkout_key']),
    checkoutRoot: String(row['checkout_root']),
    repoKey: String(row['repo_key']),
    kind: String(row['kind']),
    baseCommit: (row['base_commit'] as string | null) ?? null,
    ownerCaseId: (row['owner_case_id'] as string | null) ?? null,
    writerRunId: (row['writer_run_id'] as string | null) ?? null,
    lifecycle: parseJsonObject(row['lifecycle_json'] as string),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

/**
 * 临时线程严格清洗（绝不展开未清洗的原对象）：
 * - 标 ephemeral: true；
 * - 删除顶层 threadId；
 * - 拷贝 binding 并删除 binding.threadId 与 codex-thread: 前缀 binding.sessionKey；
 * - 顶层 codex-thread: 前缀 sessionKey 置 null；
 * - 若对象含现场标志则置 hasScene=canOpenScene=false。
 */
export function sanitizeEphemeralBoardRun<T extends Record<string, unknown>>(
  run: T,
  isEphemeral: boolean,
): T {
  if (!isEphemeral) return run;
  const copy: Record<string, unknown> = { ...run, ephemeral: true };
  delete copy['threadId'];

  const rawBinding = copy['binding'];
  if (rawBinding && typeof rawBinding === 'object' && !Array.isArray(rawBinding)) {
    const cleanBinding: Record<string, unknown> = {
      ...(rawBinding as Record<string, unknown>),
    };
    delete cleanBinding['threadId'];
    if (
      typeof cleanBinding['sessionKey'] === 'string' &&
      cleanBinding['sessionKey'].startsWith(CODEX_THREAD_KEY_PREFIX)
    ) {
      delete cleanBinding['sessionKey'];
    }
    copy['binding'] = cleanBinding;
  }

  if (
    typeof copy['sessionKey'] === 'string' &&
    copy['sessionKey'].startsWith(CODEX_THREAD_KEY_PREFIX)
  ) {
    copy['sessionKey'] = null;
  }

  if ('hasScene' in copy) copy['hasScene'] = false;
  if ('canOpenScene' in copy) copy['canOpenScene'] = false;
  return copy as T;
}

function extractChangeCounts(result: Record<string, unknown> | null): {
  readonly changedCount?: number;
  readonly addedCount?: number;
  readonly deletedCount?: number;
} {
  if (!result) return {};
  const manifest =
    result['manifest'] && typeof result['manifest'] === 'object' && !Array.isArray(result['manifest'])
      ? (result['manifest'] as Record<string, unknown>)
      : null;

  const changed = Array.isArray(result['changed'])
    ? result['changed']
    : Array.isArray(manifest?.['changed'])
      ? manifest!['changed']
      : null;
  const added = Array.isArray(result['added'])
    ? result['added']
    : Array.isArray(manifest?.['added'])
      ? manifest!['added']
      : null;
  const deleted = Array.isArray(result['deleted'])
    ? result['deleted']
    : Array.isArray(manifest?.['deleted'])
      ? manifest!['deleted']
      : null;

  if (!changed && !added && !deleted) return {};
  return {
    changedCount: changed ? changed.length : 0,
    addedCount: added ? added.length : 0,
    deletedCount: deleted ? deleted.length : 0,
  };
}

function extractEvidenceCounts(result: Record<string, unknown> | null): {
  readonly beforeCount: number;
  readonly afterCount: number;
} {
  if (!result) return { beforeCount: 0, afterCount: 0 };
  if (Array.isArray(result['evidence'])) {
    let beforeCount = 0;
    let afterCount = 0;
    for (const item of result['evidence']) {
      if (!item || typeof item !== 'object') continue;
      const kind = (item as Record<string, unknown>)['kind'];
      if (kind === 'before') beforeCount += 1;
      else if (kind === 'after') afterCount += 1;
    }
    return { beforeCount, afterCount };
  }
  const beforeCount = Array.isArray(result['beforeImages']) ? result['beforeImages'].length : 0;
  const afterCount = Array.isArray(result['afterImages']) ? result['afterImages'].length : 0;
  return { beforeCount, afterCount };
}

/**
 * 同步结构化复核 Git linked worktree（绝不把普通非 Git 目录误判为 available/retained）：
 * 1. 目录存在；
 * 2. .git 为普通文件且含 gitdir: <adminDir>；
 * 3. <adminDir> 存在且含 commondir（指向真实 commonDir）与反向 gitdir（指回本树 .git），且 <adminDir> 位于 <commonDir>/worktrees/<name> 下；
 * 4. 若提供了 sourceCheckoutRoot 且存在 .git，核对同一仓库 commonDir。
 */
export function verifyLinkedWorktreeSync(
  worktreePath: string,
  sourceCheckoutRoot?: string | null,
): WorktreeRetentionItem {
  try {
    const resolved = realpathSafe(worktreePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return {
        group: 'missing',
        state: 'missing',
        path: worktreePath,
        verifiedWorktreePath: null,
      };
    }

    const dotGitPath = path.join(resolved, '.git');
    if (!fs.existsSync(dotGitPath) || !fs.lstatSync(dotGitPath).isFile()) {
      // 普通目录或缺少 linked .git 指针：绝不可伪造 available/retained！
      return {
        group: 'unknown',
        state: 'unchecked',
        path: worktreePath,
        verifiedWorktreePath: null,
      };
    }

    const dotGitText = fs.readFileSync(dotGitPath, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/i.exec(dotGitText);
    if (!match) {
      return { group: 'unknown', state: 'unchecked', path: worktreePath, verifiedWorktreePath: null };
    }
    const rawGitDir = match[1]!.trim();
    const absGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(resolved, rawGitDir);
    if (!fs.existsSync(absGitDir) || !fs.statSync(absGitDir).isDirectory()) {
      return { group: 'unknown', state: 'unchecked', path: worktreePath, verifiedWorktreePath: null };
    }
    const realGitDir = realpathSafe(absGitDir);

    const commondirFile = path.join(realGitDir, 'commondir');
    const backGitDirFile = path.join(realGitDir, 'gitdir');
    if (!fs.existsSync(commondirFile) || !fs.existsSync(backGitDirFile)) {
      return { group: 'unknown', state: 'unchecked', path: worktreePath, verifiedWorktreePath: null };
    }

    const rawCommon = fs.readFileSync(commondirFile, 'utf8').trim();
    const absCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(realGitDir, rawCommon);
    if (!fs.existsSync(absCommon) || !fs.statSync(absCommon).isDirectory()) {
      return { group: 'unknown', state: 'unchecked', path: worktreePath, verifiedWorktreePath: null };
    }
    const realCommon = realpathSafe(absCommon);
    const worktreesAdminRoot = realpathSafe(path.join(realCommon, 'worktrees'));
    if (
      !isWithinRootWin(realGitDir, worktreesAdminRoot) ||
      foldPathKey(realGitDir) === foldPathKey(worktreesAdminRoot)
    ) {
      return { group: 'unknown', state: 'unchecked', path: worktreePath, verifiedWorktreePath: null };
    }

    const rawBack = fs.readFileSync(backGitDirFile, 'utf8').trim();
    const absBack = path.isAbsolute(rawBack) ? rawBack : path.resolve(realGitDir, rawBack);
    if (foldPathKey(realpathSafe(absBack)) !== foldPathKey(realpathSafe(dotGitPath))) {
      return { group: 'unknown', state: 'unchecked', path: worktreePath, verifiedWorktreePath: null };
    }

    if (typeof sourceCheckoutRoot === 'string' && sourceCheckoutRoot.trim().length > 0) {
      const srcDotGit = path.join(realpathSafe(sourceCheckoutRoot.trim()), '.git');
      if (fs.existsSync(srcDotGit) && fs.lstatSync(srcDotGit).isDirectory()) {
        if (foldPathKey(realpathSafe(srcDotGit)) !== foldPathKey(realCommon)) {
          return { group: 'unknown', state: 'unchecked', path: worktreePath, verifiedWorktreePath: null };
        }
      }
    }

    return {
      group: 'retained',
      state: 'available',
      path: worktreePath,
      verifiedWorktreePath: resolved,
    };
  } catch {
    return {
      group: 'missing',
      state: 'missing',
      path: worktreePath,
      verifiedWorktreePath: null,
    };
  }
}

function defaultVerifyWorktreeRetention(input: {
  readonly worktreePath: string;
  readonly workspace: BoardWorkspaceProjection | null;
}): WorktreeRetentionItem {
  const sourceCheckoutRoot =
    typeof input.workspace?.lifecycle['sourceCheckoutRoot'] === 'string'
      ? input.workspace.lifecycle['sourceCheckoutRoot']
      : null;
  return verifyLinkedWorktreeSync(input.worktreePath, sourceCheckoutRoot);
}

export interface ProjectBoardRunOptions {
  readonly db: SqliteDatabaseLike;
  readonly row: Record<string, unknown>;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly conversationId: string | null;
  readonly caseTemplate?: CaseTemplate;
  readonly caseTitle?: string | null;
  readonly workspace: BoardWorkspaceProjection | null;
  readonly vis: BlindVisibilityContext;
  readonly viewer?: VisibilityViewer;
  readonly readDiskSizes?: boolean;
  readonly verifyWorktreeRetention?: boolean;
  readonly retentionVerifier?: WorktreeRetentionVerifier;
  readonly runsDir?: string;
}

const VALID_CASE_TEMPLATE_SET: ReadonlySet<string> = new Set([
  'single',
  'consult',
  'review_loop',
  'salon',
]);

/**
 * 完整看板 Run 投影，严格遵守双重遮罩硬顺序：
 * 1. 先盲审白名单投影（屏蔽时绝不读盘、清空正文/绑定/锁键/产物/现场，保留 canStop）；
 * 2. 再经 resolveRunBindingAndEphemeralOnRead + sanitizeEphemeralBoardRun 清洗临时轮；
 * 3. 最后展开看板装饰字段（列表不读磁盘大小，详情读授权文件实际字节与实时复核 worktree）。
 */
export function projectBoardRun(options: ProjectBoardRunOptions): BoardRunProjection {
  const {
    db,
    row,
    projectId,
    projectRoot,
    conversationId,
    workspace,
    vis,
    viewer = 'external',
    readDiskSizes = false,
    verifyWorktreeRetention = false,
    retentionVerifier,
    runsDir,
  } = options;

  const runId = String(row['id']);
  const status = String(row['status']) as RunStatus;
  const canStop = !isTerminalRunStatus(status);
  const rawExecution = parseJsonObject(row['execution_json'] as string);
  const rawCaseTemplate = options.caseTemplate ?? row['_case_template'];
  const caseTemplate: CaseTemplate | undefined =
    typeof rawCaseTemplate === 'string' && VALID_CASE_TEMPLATE_SET.has(rawCaseTemplate)
      ? (rawCaseTemplate as CaseTemplate)
      : undefined;
  const rawCaseTitle = options.caseTitle !== undefined ? options.caseTitle : row['_case_title'];
  const nonBlindCaseTitle: string | null =
    typeof rawCaseTitle === 'string' && rawCaseTitle.trim().length > 0 ? rawCaseTitle.trim() : null;

  // Step 1: 盲审未公开 Run 严格白名单重建（零磁盘读取，caseTitle 强制置 null 防泄漏）
  if (viewer !== 'internal_gather' && vis.hiddenRunIds.has(runId)) {
    const safeExec: Record<string, unknown> = {};
    for (const k of ['progress', 'phase', 'stage', 'inlinePeerActive']) {
      if (rawExecution[k] !== undefined) safeExec[k] = rawExecution[k];
    }
    return {
      id: runId,
      runId,
      caseId: String(row['case_id']),
      ...(caseTemplate ? { caseTemplate } : {}),
      caseTitle: null,
      segment: Number(row['segment']),
      triggerPostId: row['trigger_post_id'] !== null ? Number(row['trigger_post_id']) : null,
      memberId: String(row['member_id']),
      workspaceId: (row['workspace_id'] as string | null) ?? null,
      adapter: String(row['adapter']),
      purpose: String(row['purpose']),
      access: String(row['access']) as RunAccess,
      instanceId: String(row['instance_id']),
      input: {},
      execution: safeExec,
      binding: {},
      sessionKey: null,
      memoryKey: null,
      turnId: null,
      status,
      reason: (row['reason'] as string | null) ?? null,
      sendState: String(row['send_state']) as SendState,
      activityText: BLIND_HIDDEN_ACTIVITY_TEXT,
      result: null,
      createdAt: String(row['created_at']),
      startedAt: (row['started_at'] as string | null) ?? null,
      updatedAt: String(row['updated_at']),
      endedAt: (row['ended_at'] as string | null) ?? null,
      releasedAt: (row['released_at'] as string | null) ?? null,
      projectId,
      conversationId,
      canStop,
      hasScene: false,
      canOpenScene: false,
      preview: null,
      reportPreview: null,
      reportTruncated: false,
      hasReport: false,
      hasDiff: false,
      reportBytes: 0,
      diffBytes: 0,
      reportPath: null,
      diffPath: null,
      beforeCount: 0,
      afterCount: 0,
      hidden: true,
      blindPending: true,
      visibilityReason: BLIND_VISIBILITY_REASON,
    };
  }

  // Step 2: 读边界纠正旧持久 single 误标并执行临时线程清洗
  const input = parseJsonObject(row['input_json'] as string);
  const { binding: resolvedBinding, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
    case_id: String(row['case_id']),
    adapter: String(row['adapter']),
    input_json: row['input_json'] as string,
    binding_json: row['binding_json'] as string,
  });

  const baseForSanitize = {
    binding: resolvedBinding,
    sessionKey: (row['session_key'] as string | null) ?? null,
    ...(typeof resolvedBinding['threadId'] === 'string' && resolvedBinding['threadId'].trim().length > 0
      ? { threadId: resolvedBinding['threadId'].trim() }
      : {}),
  };
  const sanitized = sanitizeEphemeralBoardRun(baseForSanitize, isEphemeral);
  const cleanBinding = sanitized.binding as Record<string, unknown>;
  const cleanSessionKey = sanitized.sessionKey as string | null;
  const cleanThreadId =
    !isEphemeral && typeof sanitized.threadId === 'string' && sanitized.threadId.length > 0
      ? sanitized.threadId
      : undefined;

  // Step 3: 展开看板装饰、产物元数据与 worktree 留存观测
  const result = typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null;
  const inputWs =
    input['workspace'] && typeof input['workspace'] === 'object' && !Array.isArray(input['workspace'])
      ? (input['workspace'] as Record<string, unknown>)
      : null;

  const isExplicitDirect =
    workspace?.kind === 'direct' ||
    input['isolation'] === 'direct' ||
    inputWs?.['mode'] === 'direct';
  const candidateWorktreePath =
    !isExplicitDirect
      ? (typeof cleanBinding['worktreePath'] === 'string' && cleanBinding['worktreePath'].trim().length > 0
          ? cleanBinding['worktreePath'].trim()
          : typeof workspace?.lifecycle['worktreePath'] === 'string' &&
              workspace.lifecycle['worktreePath'].trim().length > 0
            ? workspace.lifecycle['worktreePath'].trim()
            : workspace?.kind === 'worktree'
              ? workspace.checkoutRoot
              : undefined)
      : undefined;

  const isWorktree =
    !isExplicitDirect &&
    (workspace?.kind === 'worktree' ||
      input['isolation'] === 'worktree' ||
      inputWs?.['mode'] === 'worktree' ||
      Boolean(candidateWorktreePath));
  const isolation: 'direct' | 'worktree' | undefined = isWorktree
    ? 'worktree'
    : isExplicitDirect
      ? 'direct'
      : undefined;

  const hasValidSceneTarget = Boolean(
    cleanThreadId ||
      candidateWorktreePath ||
      (workspace?.checkoutRoot && workspace.checkoutRoot.trim().length > 0) ||
      (projectRoot && projectRoot.trim().length > 0),
  );
  const hasScene = !isEphemeral && hasValidSceneTarget;
  const canOpenScene = hasScene;

  const rawReportPath = result?.['reportPath'] ?? result?.['artifactPath'] ?? null;
  const rawDiffPath = result?.['diffPath'] ?? null;
  const reportPath = resolveAuthorizedArtifactPath(rawReportPath, 'report', runId, runsDir);
  const diffPath = resolveAuthorizedArtifactPath(rawDiffPath, 'diff', runId, runsDir);

  const reportPreview =
    typeof result?.['reportPreview'] === 'string'
      ? result['reportPreview']
      : typeof result?.['preview'] === 'string'
        ? result['preview']
        : null;
  const preview =
    typeof result?.['preview'] === 'string'
      ? result['preview']
      : typeof result?.['summary'] === 'string'
        ? result['summary']
        : reportPreview;

  const previewBytes = reportPreview ? Buffer.byteLength(reportPreview, 'utf8') : 0;
  let reportBytes = previewBytes;
  let diffBytes = 0;
  let actualReportFileBytes: number | null = null;
  if (readDiskSizes) {
    actualReportFileBytes = readAuthorizedFileSize(reportPath);
    reportBytes = actualReportFileBytes !== null ? actualReportFileBytes : previewBytes;
    const actualDiffFileBytes = readAuthorizedFileSize(diffPath);
    diffBytes = actualDiffFileBytes !== null ? actualDiffFileBytes : 0;
  }

  const reportTruncated = Boolean(
    result?.['reportTruncated'] === true ||
      (Boolean(reportPath) && !reportPreview) ||
      (typeof reportPreview === 'string' && reportPreview.endsWith('…')) ||
      (actualReportFileBytes !== null && actualReportFileBytes > previewBytes),
  );

  const hasReport = Boolean(reportPath || (reportPreview !== null && reportPreview.length > 0));
  const hasDiff = Boolean(diffPath);
  const { beforeCount, afterCount } = extractEvidenceCounts(result);
  const changeCounts = extractChangeCounts(result);

  let worktreeState: WorktreeRetentionState | undefined;
  let worktreeRetentionItem: WorktreeRetentionItem | undefined;
  if (isWorktree) {
    if (verifyWorktreeRetention && candidateWorktreePath) {
      const verified = retentionVerifier
        ? retentionVerifier({
            runId,
            adapter: String(row['adapter']),
            worktreePath: candidateWorktreePath,
            workspace,
          })
        : defaultVerifyWorktreeRetention({ worktreePath: candidateWorktreePath, workspace });
      worktreeRetentionItem = verified;
      worktreeState = verified.state;
    } else {
      // 无观测一律 unchecked / group: unknown，绝不伪造已盘点分类
      worktreeState = 'unchecked';
      worktreeRetentionItem = {
        group: 'unknown',
        state: 'unchecked',
        path: candidateWorktreePath ?? null,
        verifiedWorktreePath: null,
      };
    }
  }

  const projected: BoardRunProjection = {
    id: runId,
    runId,
    caseId: String(row['case_id']),
    ...(caseTemplate ? { caseTemplate } : {}),
    caseTitle: nonBlindCaseTitle,
    segment: Number(row['segment']),
    triggerPostId: row['trigger_post_id'] !== null ? Number(row['trigger_post_id']) : null,
    memberId: String(row['member_id']),
    workspaceId: (row['workspace_id'] as string | null) ?? null,
    adapter: String(row['adapter']),
    purpose: String(row['purpose']),
    access: String(row['access']) as RunAccess,
    instanceId: String(row['instance_id']),
    input,
    execution: rawExecution,
    binding: cleanBinding,
    sessionKey: cleanSessionKey,
    memoryKey: (row['memory_key'] as string | null) ?? null,
    turnId: (row['turn_id'] as string | null) ?? null,
    status,
    reason: (row['reason'] as string | null) ?? null,
    sendState: String(row['send_state']) as SendState,
    activityText: (row['activity_text'] as string | null) ?? null,
    result,
    createdAt: String(row['created_at']),
    startedAt: (row['started_at'] as string | null) ?? null,
    updatedAt: String(row['updated_at']),
    endedAt: (row['ended_at'] as string | null) ?? null,
    releasedAt: (row['released_at'] as string | null) ?? null,
    projectId,
    conversationId,
    ...(isEphemeral ? { ephemeral: true } : {}),
    ...(isolation ? { isolation } : {}),
    ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
    ...(candidateWorktreePath ? { worktree: candidateWorktreePath } : {}),
    canStop,
    hasScene,
    canOpenScene,
    preview,
    reportPreview,
    reportTruncated,
    hasReport,
    hasDiff,
    reportBytes,
    diffBytes,
    reportPath,
    diffPath,
    beforeCount,
    afterCount,
    ...changeCounts,
    ...(worktreeState ? { worktreeState } : {}),
    ...(worktreeRetentionItem ? { worktreeRetentionItem } : {}),
  };

  return projected;
}

/** 外部 board_detail({ caseId }).runs[] 内嵌 Run 投影：共享盲审与临时线程清洗，不强行套用完整看板产物装饰。 */
export function projectEmbeddedCaseRun(
  db: SqliteDatabaseLike,
  row: Record<string, unknown>,
  vis: BlindVisibilityContext,
  viewer: VisibilityViewer = 'external',
): Record<string, unknown> {
  const runId = String(row['id']);
  const status = String(row['status']) as RunStatus;
  const canStop = !isTerminalRunStatus(status);
  const releasedAt = (row['released_at'] as string | null) ?? null;

  if (viewer !== 'internal_gather' && vis.hiddenRunIds.has(runId)) {
    return {
      id: runId,
      runId,
      caseId: String(row['case_id']),
      segment: Number(row['segment']),
      triggerPostId: row['trigger_post_id'] !== null ? Number(row['trigger_post_id']) : null,
      memberId: String(row['member_id']),
      adapter: String(row['adapter']),
      purpose: String(row['purpose']),
      access: String(row['access']),
      instanceId: String(row['instance_id']),
      status,
      reason: (row['reason'] as string | null) ?? null,
      sendState: String(row['send_state']),
      activityText: BLIND_HIDDEN_ACTIVITY_TEXT,
      binding: {},
      sessionKey: null,
      isUnresolvedUnknown: status === 'unknown' && releasedAt === null,
      canStop,
      hasScene: false,
      canOpenScene: false,
      hidden: true,
      blindPending: true,
      visibilityReason: BLIND_VISIBILITY_REASON,
      createdAt: String(row['created_at']),
      startedAt: (row['started_at'] as string | null) ?? null,
      updatedAt: String(row['updated_at']),
      endedAt: (row['ended_at'] as string | null) ?? null,
      releasedAt,
    };
  }

  const { binding: resolvedBinding, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, {
    case_id: String(row['case_id']),
    adapter: String(row['adapter']),
    input_json: row['input_json'] as string,
    binding_json: row['binding_json'] as string,
  });

  const rawEmbedded: Record<string, unknown> = {
    id: runId,
    runId,
    caseId: String(row['case_id']),
    segment: Number(row['segment']),
    triggerPostId: row['trigger_post_id'] !== null ? Number(row['trigger_post_id']) : null,
    memberId: String(row['member_id']),
    adapter: String(row['adapter']),
    purpose: String(row['purpose']),
    access: String(row['access']),
    instanceId: String(row['instance_id']),
    status,
    reason: (row['reason'] as string | null) ?? null,
    sendState: String(row['send_state']),
    activityText: (row['activity_text'] as string | null) ?? null,
    binding: resolvedBinding,
    sessionKey: (row['session_key'] as string | null) ?? null,
    ...(typeof resolvedBinding['threadId'] === 'string' && resolvedBinding['threadId'].trim().length > 0
      ? { threadId: resolvedBinding['threadId'].trim() }
      : {}),
    isUnresolvedUnknown: status === 'unknown' && releasedAt === null,
    canStop,
    createdAt: String(row['created_at']),
    startedAt: (row['started_at'] as string | null) ?? null,
    updatedAt: String(row['updated_at']),
    endedAt: (row['ended_at'] as string | null) ?? null,
    releasedAt,
  };

  return sanitizeEphemeralBoardRun(rawEmbedded, isEphemeral);
}

/** 看板 Case 列表紧凑投影（projectCompactCase），支持页级复用 BlindVisibilityContext。 */
export function projectCompactCase(
  db: SqliteDatabaseLike,
  row: Record<string, unknown>,
  vis?: BlindVisibilityContext,
): BoardCompactCaseProjection {
  const caseId = String(row['id']);
  const state = row['state'] as CaseState;
  const reason = (row['reason'] as string | null) ?? null;
  const segment = Number(row['segment']);
  const revision = Number(row['revision']);
  const template = row['template'] as CaseTemplate;
  const config = parseJsonObject(row['config_json'] as string);

  const activeCountRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs
       WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
    )
    .get(caseId) as { cnt?: number } | undefined;
  const activeRunCount = Number(activeCountRow?.cnt ?? 0);

  const unresolvedRows = db
    .prepare(
      `SELECT id FROM runs
       WHERE case_id = ? AND status = 'unknown' AND released_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId) as Array<{ id: string }>;
  const unresolvedRunIds = unresolvedRows.map((r) => r.id);

  const effectiveVis = vis ?? buildBlindVisibilityContext(db, caseId);
  const rawExit = resolveCaseExitEnvelope(
    db,
    caseId,
    template,
    config,
    segment,
    revision,
    Number(row['current_v']),
    Number(row['current_q']),
    activeRunCount,
    state,
    reason,
    unresolvedRunIds,
    effectiveVis.blockingBlind,
  );

  let boardExit: BoardCaseExitProjection | null = null;
  if (rawExit && state !== 'running') {
    boardExit = {
      class: rawExit.class ?? rawExit.exitClass,
      reason: rawExit.reason,
      ...(rawExit.anchor !== undefined
        ? { anchor: rawExit.anchor as unknown as Readonly<Record<string, unknown>> }
        : {}),
      segment: rawExit.segment ?? segment,
      revision: rawExit.revision ?? revision,
      activeRunCount: rawExit.activeRunCount ?? activeRunCount,
      unresolvedRunIds: rawExit.unresolvedRunIds ?? unresolvedRunIds,
      suggestedActions: rawExit.suggestedActions,
    };
  }

  return {
    caseId,
    template,
    projectId: String(row['project_id']),
    projectRoot: String(row['project_root']),
    title: String(row['title']),
    state,
    reason,
    revision,
    segment,
    waitId: `${caseId}.s${segment}`,
    remainingRuns: Number(row['remaining_runs']),
    blindReviewPending: effectiveVis.blindReviewPending,
    blockingBlind: effectiveVis.blockingBlind,
    unresolvedRunIds,
    exit: boardExit,
    activeRunCount,
    conversationId: (row['conversation_id'] as string | null) ?? null,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    closedAt: (row['closed_at'] as string | null) ?? null,
  };
}
