// packages/store/src/queries-views-extra.ts — artifact 路径授权切片与 reconcile 目标核验（从 queries-views.ts 拆出以保持 <=800 行）

import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  QUERY_VIEW_LIMIT_BOUNDS,
  type RunStatus,
} from '@ovsr/protocol';
import {
  alignUtf8Boundary,
  alignUtf8Start,
  resolveAuthorizedArtifactPath,
} from './board-artifact.ts';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { isIsolatedBlindSessionRun } from './legacy-payloads.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import { type VisibilityViewer } from './visibility.ts';

export const ARTIFACT_DEFAULT_LIMIT = 4096 as const;
export const ARTIFACT_MIN_LIMIT = QUERY_VIEW_LIMIT_BOUNDS.artifact!.min;
export const ARTIFACT_MAX_LIMIT = QUERY_VIEW_LIMIT_BOUNDS.artifact!.max;

export { alignUtf8Boundary as alignUtf8End };

export interface QueryArtifactInput {
  readonly runId?: string;
  readonly postId?: number;
  readonly kind?: 'report' | 'diff';
  readonly offset?: number;
  readonly limit?: number;
  readonly viewer?: VisibilityViewer;
  /** 可选归档根目录约束：提供时严格锚定产物路径在 runsDir 内并拒绝符号链接逃逸。 */
  readonly runsDir?: string;
  /** 可选自定义磁盘读取器（用于测试验证路径授权与符号链接边界不误读越界文件）。 */
  readonly readFileBytes?: (filePath: string) => Uint8Array;
}

export interface QueryArtifactViewResult {
  readonly runId: string | null;
  readonly postId: number | null;
  readonly kind: 'report' | 'diff';
  readonly content: string | null;
  readonly offset: number | null;
  readonly nextOffset: number | null;
  readonly totalBytes: number | null;
  readonly hasMore: boolean;
  readonly hidden: boolean;
  readonly blindPending: boolean;
  readonly reason: string | null;
}

/**
 * view='artifact'：支持 runId 或 postId 二选一、UTF-8 字节分页（offset 默认 0、limit 默认 4096、范围 4..65536）；
 * 严守路径授权与符号链接边界（外部查询不设盲审硬锁，Worker 侧盲审隔离由 visibility.ts 单独守卫）。
 */
export function queryArtifactView(
  db: SqliteDatabaseLike,
  input: QueryArtifactInput,
): QueryArtifactViewResult {
  const hasRunId = typeof input.runId === 'string' && input.runId.trim().length > 0;
  const hasPostId = typeof input.postId === 'number';
  if (hasRunId === hasPostId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'artifact 查询必须且仅能提供 runId 或 postId 之一。', {
      reason: 'invalid_artifact_selector',
    });
  }
  const kind = input.kind ?? 'report';
  if (kind !== 'report' && kind !== 'diff') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效 artifact kind：${String(kind)}`);
  }
  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'artifact.offset 必须为非负整数。');
  }
  const limit = input.limit ?? ARTIFACT_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < ARTIFACT_MIN_LIMIT || limit > ARTIFACT_MAX_LIMIT) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `artifact.limit 必须为 ${ARTIFACT_MIN_LIMIT}–${ARTIFACT_MAX_LIMIT} 的整数。`,
    );
  }
  const viewer = input.viewer ?? 'external';

  let caseId: string;
  let resolvedRunId: string | null = null;
  let resolvedPostId: number | null = null;
  let filePath: string | null = null;

  if (hasRunId) {
    const runId = input.runId!.trim();
    const row = db
      .prepare(`SELECT id, case_id, result_json FROM runs WHERE id = ?`)
      .get(runId) as { id: string; case_id: string; result_json: string | null } | undefined;
    if (!row) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`, {
        reason: 'run_not_found',
      });
    }
    caseId = row.case_id;
    resolvedRunId = row.id;
    const res = parseJsonObject(row.result_json);
    if (kind === 'diff') {
      filePath = typeof res['diffPath'] === 'string' ? res['diffPath'] : null;
    } else {
      filePath =
        typeof res['reportPath'] === 'string'
          ? res['reportPath']
          : typeof res['artifactPath'] === 'string'
            ? res['artifactPath']
            : null;
    }
  } else {
    const postId = input.postId!;
    if (!Number.isSafeInteger(postId) || postId < 1) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'artifact.postId 必须为正整数。');
    }
    const row = db
      .prepare(`SELECT id, case_id, source_run_id, payload_json FROM posts WHERE id = ?`)
      .get(postId) as { id: number; case_id: string; source_run_id: string | null; payload_json: string } | undefined;
    if (!row) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到帖子：${postId}`);
    caseId = row.case_id;
    resolvedPostId = row.id;
    resolvedRunId = row.source_run_id;
    const payload = parseJsonObject(row.payload_json);
    if (kind === 'diff') {
      filePath = typeof payload['diffPath'] === 'string' ? payload['diffPath'] : null;
    } else {
      filePath =
        typeof payload['reportPath'] === 'string'
          ? payload['reportPath']
          : typeof payload['artifactPath'] === 'string'
            ? payload['artifactPath']
            : null;
    }
    if (!filePath && resolvedRunId) {
      const rRow = db.prepare(`SELECT result_json FROM runs WHERE id = ?`).get(resolvedRunId) as
        | { result_json: string | null }
        | undefined;
      const rObj = parseJsonObject(rRow?.result_json);
      if (kind === 'diff') {
        filePath = typeof rObj['diffPath'] === 'string' ? rObj['diffPath'] : null;
      } else {
        filePath =
          typeof rObj['reportPath'] === 'string'
            ? rObj['reportPath']
            : typeof rObj['artifactPath'] === 'string'
              ? rObj['artifactPath']
              : null;
      }
    }
  }

  if (!filePath) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到 ${kind} 产物路径。`, {
      reason: 'artifact_not_found',
    });
  }

  if (!resolvedRunId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '产物缺少所属运行标识，已拒绝读取。',
      { reason: 'artifact_path_escape' },
    );
  }

  let authorizedPath = filePath;
  if (input.runsDir) {
    const resolved = resolveAuthorizedArtifactPath(
      filePath,
      kind,
      resolvedRunId,
      input.runsDir,
    );
    if (!resolved) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        '产物路径越界、扩展名不合法或包含符号链接，已拒绝读取。',
        { reason: 'artifact_path_escape' },
      );
    }
    authorizedPath = resolved;
  }

  if (input.readFileBytes) {
    const buf = Buffer.from(input.readFileBytes(authorizedPath));
    const totalBytes = buf.byteLength;
    const start = alignUtf8Start(buf, offset);
    const rawEnd = Math.min(start + limit, totalBytes);
    const end = alignUtf8Boundary(buf, start, rawEnd);
    const slice = buf.subarray(start, end);
    const hasMore = end < totalBytes;

    return {
      runId: resolvedRunId,
      postId: resolvedPostId,
      kind,
      content: slice.toString('utf8'),
      offset: start,
      nextOffset: hasMore ? end : null,
      totalBytes,
      hasMore,
      hidden: false,
      blindPending: false,
      reason: null,
    };
  }

  // 有界窗口读取：仅从 offset 起读取最多 limit+8 字节并双边界对齐 UTF-8 码点，严禁将超大产物整文件载入内存
  const fd = fs.openSync(authorizedPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `产物目标不是普通文件：${kind}`, {
        reason: 'artifact_not_found',
      });
    }
    const totalBytes = stat.size;
    const rawStart = Math.min(offset, totalBytes);
    const wantBytes = Math.min(limit + 8, Math.max(0, totalBytes - rawStart));
    const windowBuf = Buffer.allocUnsafe(Math.max(1, wantBytes));
    let bytesRead = 0;
    while (bytesRead < wantBytes) {
      const n = fs.readSync(fd, windowBuf, bytesRead, wantBytes - bytesRead, rawStart + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    const loaded = windowBuf.subarray(0, bytesRead);
    const relStart = alignUtf8Start(loaded, 0);
    const start = rawStart + relStart;
    const rawRelEnd = Math.min(relStart + limit, bytesRead);
    const relEnd = alignUtf8Boundary(loaded, relStart, rawRelEnd);
    const slice = loaded.subarray(relStart, relEnd);
    const end = rawStart + relEnd;
    const hasMore = end < totalBytes;

    return {
      runId: resolvedRunId,
      postId: resolvedPostId,
      kind,
      content: slice.toString('utf8'),
      offset: start,
      nextOffset: hasMore ? end : null,
      totalBytes,
      hasMore,
      hidden: false,
      blindPending: false,
      reason: null,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** view='reconcile' 读侧目标核验：仅非临时、非隔离盲审链且已有线程绑定的 codex-gpt 允许外部对账（保留内部 internal_gather 能力）。 */
export function queryReconcileTargetRead(
  db: SqliteDatabaseLike,
  runId: string,
  viewer: VisibilityViewer = 'external',
): {
  readonly runId: string;
  readonly caseId: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly status: RunStatus;
  readonly hiddenByBlind: boolean;
  readonly cwd: string;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly input: Readonly<Record<string, unknown>>;
} {
  const row = db
    .prepare(
      `SELECT r.id, r.case_id, r.adapter, r.status, r.turn_id, r.input_json, r.binding_json,
              c.project_root, w.checkout_root, w.lifecycle_json
       FROM runs r
       JOIN cases c ON c.id = r.case_id
       LEFT JOIN workspaces w ON w.id = r.workspace_id
       WHERE r.id = ?`,
    )
    .get(runId) as
    | {
        id: string; case_id: string; adapter: string; status: RunStatus;
        turn_id: string | null; input_json: string; binding_json: string;
        project_root: string; checkout_root: string | null; lifecycle_json: string | null;
      }
    | undefined;
  if (!row) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`, {
      reason: 'run_not_found',
    });
  }

  if (row.adapter !== 'codex-gpt') {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, 'reconcile 仅支持持久化 codex-gpt 运行。', {
      reason: 'reconcile_unsupported_adapter',
    });
  }
  const inp = parseJsonObject(row.input_json);
  const { binding, isEphemeral } = resolveRunBindingAndEphemeralOnRead(db, row);
  if (isEphemeral) {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, 'reconcile 仅支持非临时（persistent）codex-gpt 运行。', {
      reason: 'reconcile_ephemeral_unsupported',
    });
  }
  if (viewer !== 'internal_gather' && isIsolatedBlindSessionRun(binding, inp)) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      'reconcile 拒绝访问隔离持久盲审 seed 或 self_only 续聊运行（外部禁止读取内部盲审会话绑定）。',
      { reason: 'reconcile_isolated_blind_unsupported' },
    );
  }
  const threadId = typeof binding['threadId'] === 'string' ? binding['threadId'].trim() : '';
  if (!threadId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `运行 ${runId} 尚未绑定外部 threadId，无法 reconcile。`, {
      reason: 'thread_not_bound',
    });
  }
  const bindingTurnId =
    typeof binding['turnId'] === 'string' && binding['turnId'].trim().length > 0
      ? binding['turnId'].trim()
      : null;
  const lc = row.lifecycle_json ? parseJsonObject(row.lifecycle_json) : {};
  const cwd =
    typeof lc['worktreeCwd'] === 'string' && lc['worktreeCwd'].length > 0
      ? lc['worktreeCwd']
      : (row.checkout_root ?? row.project_root);

  return {
    runId: row.id,
    caseId: row.case_id,
    threadId,
    turnId: bindingTurnId ?? row.turn_id,
    status: row.status,
    hiddenByBlind: false,
    cwd,
    binding,
    input: inp,
  };
}
