// packages/store/src/queries-views-extra.ts — artifact 读盘前盲审切片与 reconcile 目标核验（从 queries-views.ts 拆出以保持 <=800 行）

import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  QUERY_VIEW_LIMIT_BOUNDS,
  type RunStatus,
} from '@ovsr/protocol';
import { foldPathKey, isWithinRootWin, realpathSafe } from '@ovsr/platform';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { resolveRunBindingAndEphemeralOnRead } from './queries-legacy-helpers.ts';
import {
  buildBlindVisibilityContext,
  checkArtifactBlindBlock,
  type VisibilityViewer,
} from './visibility.ts';

export const ARTIFACT_DEFAULT_LIMIT = 4096 as const;
export const ARTIFACT_MIN_LIMIT = QUERY_VIEW_LIMIT_BOUNDS.artifact!.min;
export const ARTIFACT_MAX_LIMIT = QUERY_VIEW_LIMIT_BOUNDS.artifact!.max;

/** 回退到 UTF-8 码点边界：若 buf[rawEnd] 为续字节 (10xxxxxx)，向前退回至起始字节。 */
export function alignUtf8End(buf: Buffer, start: number, rawEnd: number): number {
  if (rawEnd >= buf.byteLength || rawEnd <= start) return rawEnd;
  let end = rawEnd;
  while (end > start && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return end > start ? end : rawEnd;
}

export interface QueryArtifactInput {
  readonly runId?: string;
  readonly postId?: number;
  readonly kind?: 'report' | 'diff';
  readonly offset?: number;
  readonly limit?: number;
  readonly viewer?: VisibilityViewer;
  /** 可选归档根目录约束：提供时严格锚定产物路径在 runsDir 内并拒绝符号链接逃逸。 */
  readonly runsDir?: string;
  /** 可选自定义磁盘读取器（用于测试验证盲审拦截绝不触发读盘）。 */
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
 * 严守硬不变量：在磁盘读取前先经单一盲审过滤器拦截，屏蔽态绝不触发文件 I/O！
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
    if (!row) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`);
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

  // 磁盘读取前强制盲审拦截！
  const vis = buildBlindVisibilityContext(db, caseId);
  const blocked = checkArtifactBlindBlock(vis, { runId: resolvedRunId, postId: resolvedPostId }, viewer);
  if (blocked) {
    return {
      runId: resolvedRunId,
      postId: resolvedPostId,
      kind,
      content: null,
      offset: null,
      nextOffset: null,
      totalBytes: null,
      hasMore: false,
      hidden: true,
      blindPending: true,
      reason: blocked.reason,
    };
  }

  if (!filePath) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到 ${kind} 产物路径。`, {
      reason: 'artifact_not_found',
    });
  }

  if (input.readFileBytes) {
    const buf = Buffer.from(input.readFileBytes(filePath));
    const totalBytes = buf.byteLength;
    const start = Math.min(offset, totalBytes);
    const rawEnd = Math.min(start + limit, totalBytes);
    const end = alignUtf8End(buf, start, rawEnd);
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

  if (input.runsDir) {
    const realRunsRoot = realpathSafe(input.runsDir);
    let isSymlink = false;
    try {
      isSymlink = fs.lstatSync(filePath).isSymbolicLink();
    } catch {
      // 交由后续 openSync 报缺失
    }
    const realTarget = realpathSafe(filePath);
    if (
      isSymlink ||
      !isWithinRootWin(realTarget, realRunsRoot) ||
      foldPathKey(realTarget) === foldPathKey(realRunsRoot)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        '产物路径越界或为符号链接，已拒绝读取。',
        { reason: 'artifact_path_escape' },
      );
    }
  }

  // 有界窗口读取：仅从 offset 起读取最多 limit+4 字节，严禁将超大产物整文件载入内存
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `产物目标不是普通文件：${kind}`, {
        reason: 'artifact_not_found',
      });
    }
    const totalBytes = stat.size;
    const start = Math.min(offset, totalBytes);
    const wantBytes = Math.min(limit + 4, Math.max(0, totalBytes - start));
    const windowBuf = Buffer.allocUnsafe(Math.max(1, wantBytes));
    let bytesRead = 0;
    while (bytesRead < wantBytes) {
      const n = fs.readSync(fd, windowBuf, bytesRead, wantBytes - bytesRead, start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    const loaded = windowBuf.subarray(0, bytesRead);
    const rawRelEnd = Math.min(limit, bytesRead);
    const relEnd = alignUtf8End(loaded, 0, rawRelEnd);
    const slice = loaded.subarray(0, relEnd);
    const end = start + relEnd;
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

/** view='reconcile' 读侧目标核验：仅持久化且已有线程绑定的 codex-gpt 允许对账；未公开盲审隐藏 Run 严禁对外泄漏 threadId/turnId。 */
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
  if (!row) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`);

  const vis = buildBlindVisibilityContext(db, row.case_id);
  const hiddenByBlind = vis.hiddenRunIds.has(row.id);
  if (hiddenByBlind && viewer !== 'internal_gather') {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `运行 ${runId} 处于未公开盲审屏蔽状态，禁止对外读取线程关联进行 reconcile。`,
      { reason: 'blind_review_pending' },
    );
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
    hiddenByBlind,
    cwd,
    binding,
    input: inp,
  };
}
