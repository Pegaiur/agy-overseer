// packages/store/src/board-artifact.ts — 看板授权产物路径校验与 UTF-8 码点对齐切片（读盘前强制盲审拦截）

import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  type BoardArtifactSlice,
} from '@ovsr/protocol';
import { foldPathKey, isWithinRootWin, realpathSafe } from '@ovsr/platform';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import {
  buildBlindVisibilityContext,
  checkArtifactBlindBlock,
  type VisibilityViewer,
} from './visibility.ts';

export const BOARD_ARTIFACT_DEFAULT_LIMIT = 24_576 as const;
export const BOARD_ARTIFACT_MIN_LIMIT = 4 as const;
export const BOARD_ARTIFACT_MAX_LIMIT = 65_536 as const;

/** 前进到 UTF-8 码点起始边界：若 buf[rawStart] 为续字节 (10xxxxxx)，向后跳过残缺字节，绝不产出 U+FFFD。 */
export function alignUtf8Start(buf: Buffer, rawStart: number): number {
  let start = Math.min(Math.max(0, rawStart), buf.byteLength);
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return start;
}

/** 回退到 UTF-8 码点结束边界：若 buf[rawEnd] 为续字节 (10xxxxxx)，向前退回至起始字节。 */
export function alignUtf8Boundary(buf: Buffer, start: number, rawEnd: number): number {
  if (rawEnd >= buf.byteLength || rawEnd <= start) return rawEnd;
  let end = rawEnd;
  while (end > start && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return end > start ? end : rawEnd;
}

function isValidRunIdSegment(runId: string): boolean {
  return (
    typeof runId === 'string' &&
    runId.length > 0 &&
    runId !== '.' &&
    runId !== '..' &&
    !/[\\/\x00-\x1f\x7f]/.test(runId)
  );
}

/** 校验产物路径归属本 Run 授权归档目录（锚定 realpath(runsDir)/runId 并拒绝目录/叶文件符号链接或 Junction）且扩展名合法（report 为 .md，diff 为 diff.patch）。 */
export function resolveAuthorizedArtifactPath(
  rawPath: unknown,
  kind: 'report' | 'diff',
  runId: string,
  runsDir?: string,
): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;

  const baseName = path.basename(trimmed).toLowerCase();
  if (kind === 'diff') {
    if (baseName !== 'diff.patch') return null;
  } else {
    if (!baseName.endsWith('.md')) return null;
  }

  try {
    if (fs.lstatSync(trimmed).isSymbolicLink()) return null;
  } catch {
    // 文件尚不存在时交由归属校验或后续读取报错
  }

  const resolved = realpathSafe(trimmed);
  const resolvedBase = path.basename(resolved).toLowerCase();
  if (kind === 'diff') {
    if (resolvedBase !== 'diff.patch') return null;
  } else {
    if (!resolvedBase.endsWith('.md')) return null;
  }

  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) return null;
  } catch {
    // 忽略不存在路径
  }

  if (runsDir) {
    if (!isValidRunIdSegment(runId)) return null;
    const realRunsRoot = realpathSafe(runsDir);
    const expectedRunDir = path.join(realRunsRoot, runId);
    if (
      !isWithinRootWin(expectedRunDir, realRunsRoot) ||
      foldPathKey(expectedRunDir) === foldPathKey(realRunsRoot)
    ) {
      return null;
    }
    try {
      const dirStat = fs.lstatSync(expectedRunDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    } catch {
      // runId 目录不存在时仍以 expectedRunDir 作为严格边界锚点
    }
    if (foldPathKey(realpathSafe(expectedRunDir)) !== foldPathKey(expectedRunDir)) {
      return null;
    }
    if (
      !isWithinRootWin(resolved, expectedRunDir) ||
      foldPathKey(resolved) === foldPathKey(expectedRunDir)
    ) {
      return null;
    }
  }
  return resolved;
}

export function readAuthorizedFileSize(filePath: string | null): number | null {
  if (!filePath) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return st.size;
  } catch {
    return null;
  }
}

/** 看板 Run 产物切片读取（读盘前强制盲审拦截、UTF-8 码点对齐、无授权目标返回空串 0 字节）。 */
export function queryBoardArtifactSliceRead(
  db: SqliteDatabaseLike,
  input: {
    readonly runId: string;
    readonly artifactKind: 'report' | 'diff';
    readonly offset?: number;
    readonly limit?: number;
    readonly runsDir?: string;
    readonly viewer?: VisibilityViewer;
    readonly readFileBytes?: (filePath: string) => Uint8Array;
  },
): BoardArtifactSlice {
  const { runId, artifactKind, runsDir, viewer = 'external' } = input;
  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'artifact offset 必须为非负整数。');
  }
  const limit = input.limit ?? BOARD_ARTIFACT_DEFAULT_LIMIT;
  if (
    !Number.isInteger(limit) ||
    limit < BOARD_ARTIFACT_MIN_LIMIT ||
    limit > BOARD_ARTIFACT_MAX_LIMIT
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `artifact limit 必须为 ${BOARD_ARTIFACT_MIN_LIMIT}–${BOARD_ARTIFACT_MAX_LIMIT} 的整数。`,
    );
  }

  const row = db
    .prepare(`SELECT id, case_id, status, result_json FROM runs WHERE id = ?`)
    .get(runId) as
    | { id: string; case_id: string; status: string; result_json: string | null }
    | undefined;
  if (!row) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`, {
      reason: 'run_not_found',
    });
  }

  // 磁盘读取前必须先过盲审拦截！
  const vis = buildBlindVisibilityContext(db, row.case_id);
  const blocked = checkArtifactBlindBlock(vis, { runId: row.id }, viewer);
  if (blocked) {
    return {
      kind: artifactKind,
      runId: row.id,
      status: row.status,
      hidden: true,
      blindPending: true,
      offset: null,
      nextOffset: null,
      totalBytes: null,
      hasMore: false,
      content: null,
      reason: blocked.reason,
    };
  }

  const result = parseJsonObject(row.result_json);
  const rawPath =
    artifactKind === 'diff'
      ? result['diffPath']
      : (result['reportPath'] ?? result['artifactPath']);
  const authorizedPath = resolveAuthorizedArtifactPath(rawPath, artifactKind, row.id, runsDir);
  if (!authorizedPath) {
    return {
      kind: artifactKind,
      runId: row.id,
      hidden: false,
      blindPending: false,
      offset: 0,
      nextOffset: null,
      totalBytes: 0,
      hasMore: false,
      content: '',
    };
  }

  let buf: Buffer;
  try {
    const reader = input.readFileBytes ?? ((p: string) => fs.readFileSync(p));
    buf = Buffer.from(reader(authorizedPath));
  } catch {
    return {
      kind: artifactKind,
      runId: row.id,
      hidden: false,
      blindPending: false,
      offset: 0,
      nextOffset: null,
      totalBytes: 0,
      hasMore: false,
      content: '',
    };
  }

  const totalBytes = buf.byteLength;
  const start = alignUtf8Start(buf, offset);
  const rawEnd = Math.min(start + limit, totalBytes);
  const end = alignUtf8Boundary(buf, start, rawEnd);
  const hasMore = end < totalBytes;

  return {
    kind: artifactKind,
    runId: row.id,
    hidden: false,
    blindPending: false,
    offset: start,
    nextOffset: hasMore ? end : null,
    totalBytes,
    hasMore,
    content: buf.subarray(start, end).toString('utf8'),
  };
}
