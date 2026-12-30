// packages/store/src/board-cursor.ts — 看板双游标编码/指纹核验与工作区路径解码折叠辅助

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri, foldFrozenCwdKey } from '@ovsr/platform';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';

export const BOARD_MAX_CURSOR_LENGTH = 512 as const;

export interface BoardCursorPayload {
  readonly updatedAt: string;
  readonly id: string;
  readonly filterHash: string;
}

/** 计算有序对象 JSON 的 SHA-1 十六进制前 12 位作为游标筛选绑定指纹（limit 不参与）。 */
export function computeBoardFilterHash(filterObj: Readonly<Record<string, unknown>>): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(filterObj).sort()) {
    const val = filterObj[key];
    ordered[key] = Array.isArray(val) ? [...val] : val;
  }
  return crypto.createHash('sha1').update(JSON.stringify(ordered), 'utf8').digest('hex').slice(0, 12);
}

export function encodeBoardCursor(updatedAt: string, id: string, filterHash: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id, filterHash }), 'utf8').toString('base64url');
}

export function decodeAndVerifyBoardCursor(
  cursor: string | undefined,
  expectedFilterHash: string,
  label: 'cursor' | 'casesCursor',
): BoardCursorPayload | null {
  if (cursor === undefined) return null;
  if (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > BOARD_MAX_CURSOR_LENGTH) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法的 ${label} 长度。`, {
      reason: 'invalid_cursor',
    });
  }
  let parsed: unknown;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
      throw new Error('non-base64url');
    }
    parsed = JSON.parse(raw);
  } catch {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `损坏的看板分页游标（${label}）。`, {
      reason: 'invalid_cursor',
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `损坏的看板分页游标（${label}）。`, {
      reason: 'invalid_cursor',
    });
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj['updatedAt'] !== 'string' ||
    obj['updatedAt'].length === 0 ||
    typeof obj['id'] !== 'string' ||
    obj['id'].length === 0 ||
    typeof obj['filterHash'] !== 'string' ||
    obj['filterHash'].length === 0
  ) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `损坏的看板分页游标（${label}）。`, {
      reason: 'invalid_cursor',
    });
  }
  if (obj['filterHash'] !== expectedFilterHash) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `看板分页游标（${label}）与当前筛选条件不匹配或跨侧混用，请重新拉取首屏。`,
      { reason: 'stale_cursor' },
    );
  }
  return {
    updatedAt: obj['updatedAt'],
    id: obj['id'],
    filterHash: obj['filterHash'],
  };
}

/**
 * 容错解码并折叠历史库内记录路径（绝不因旧库遗留脏串抛错中断看板，且对 UNC/设备/ADS/跨平台串零磁盘 I/O）。
 * 注意：外部入参 `projectPath` 严禁直接调用本函数，须先过 `assertAbsoluteLocalPathOrFileUri`。
 */
export function foldStoredBoardPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  let localPath = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      localPath = fileURLToPath(trimmed);
    } catch {
      localPath = trimmed;
    }
  }
  return foldFrozenCwdKey(localPath);
}

/** 兼容旧导出名：仅用于历史库内记录的容错折叠（与外部参数校验严格解耦）。 */
export function decodeAndFoldBoardPath(rawPath: string): string {
  return foldStoredBoardPath(rawPath);
}

export function collectCaseCandidatePaths(
  projectRoot: string,
  configJson: string | null,
): string[] {
  const out: string[] = [];
  if (typeof projectRoot === 'string' && projectRoot.trim().length > 0) {
    out.push(foldStoredBoardPath(projectRoot));
  }
  if (configJson) {
    const cfg = parseJsonObject(configJson);
    if (typeof cfg['caseCwd'] === 'string' && cfg['caseCwd'].trim().length > 0) {
      out.push(foldStoredBoardPath(cfg['caseCwd']));
    }
    if (
      typeof cfg['caseCwdRel'] === 'string' &&
      cfg['caseCwdRel'].trim().length > 0 &&
      cfg['caseCwdRel'].trim() !== '.' &&
      projectRoot.trim().length > 0
    ) {
      out.push(foldStoredBoardPath(path.join(projectRoot, cfg['caseCwdRel'].trim())));
    }
  }
  return out;
}

/** 根据外部 projectPath（强校验）或 projectId 展开解码折叠后的工作区及 Case 冻结路径集合（排序去重）。 */
export function resolveBoardWorkspaceMatchPaths(
  db: SqliteDatabaseLike,
  input: {
    readonly projectId?: string;
    readonly projectPath?: string;
    readonly explicitMatchPaths?: readonly string[];
  },
): readonly string[] {
  const pathSet = new Set<string>();
  const seedTargets = new Set<string>();

  if (input.explicitMatchPaths && input.explicitMatchPaths.length > 0) {
    for (const p of input.explicitMatchPaths) {
      if (typeof p === 'string' && p.trim().length > 0) {
        const f = foldStoredBoardPath(p);
        pathSet.add(f);
        seedTargets.add(f);
      }
    }
  }

  if (input.projectPath !== undefined) {
    const decodedTarget = assertAbsoluteLocalPathOrFileUri(input.projectPath, 'projectPath');
    const foldedTarget = foldFrozenCwdKey(decodedTarget);
    pathSet.add(foldedTarget);
    seedTargets.add(foldedTarget);
  }

  if (input.projectId && seedTargets.size === 0) {
    const caseRows = db
      .prepare(`SELECT DISTINCT project_root FROM cases WHERE project_id = ? ORDER BY project_root ASC`)
      .all(input.projectId) as Array<{ project_root: string }>;
    for (const cr of caseRows) {
      if (typeof cr.project_root === 'string' && cr.project_root.trim().length > 0) {
        const f = foldStoredBoardPath(cr.project_root);
        pathSet.add(f);
        seedTargets.add(f);
      }
    }
  }

  if (seedTargets.size > 0) {
    // 仅基于体量有界的 workspaces 表按固定序展开同物理检出/源检出路径（不动点收敛确保 filterHash 与行序无关，杜绝全量预扫 cases 表）
    const wsRows = db
      .prepare(`SELECT checkout_root, lifecycle_json FROM workspaces ORDER BY id ASC`)
      .all() as Array<{
      checkout_root: string;
      lifecycle_json: string;
    }>;
    const wsCandidates = wsRows.map((w) => {
      const lc = parseJsonObject(w.lifecycle_json);
      const list = [w.checkout_root];
      if (typeof lc['cwd'] === 'string' && lc['cwd'].length > 0) list.push(lc['cwd']);
      if (typeof lc['worktreeCwd'] === 'string' && lc['worktreeCwd'].length > 0) list.push(lc['worktreeCwd']);
      if (typeof lc['sourceCheckoutRoot'] === 'string' && lc['sourceCheckoutRoot'].length > 0) {
        list.push(lc['sourceCheckoutRoot']);
      }
      return list.map((c) => foldStoredBoardPath(c));
    });
    let changed = true;
    while (changed) {
      changed = false;
      for (const foldedList of wsCandidates) {
        if (foldedList.some((f) => seedTargets.has(f))) {
          for (const f of foldedList) {
            if (!seedTargets.has(f)) {
              seedTargets.add(f);
              changed = true;
            }
            pathSet.add(f);
          }
        }
      }
    }
  }

  return [...pathSet].sort();
}

export function rowMatchesWorkspacePaths(
  projectRoot: string,
  caseConfigJson: string | null,
  workspaceCheckoutRoot: string | null,
  workspaceLifecycleJson: string | null,
  matchSet: ReadonlySet<string>,
): boolean {
  for (const f of collectCaseCandidatePaths(projectRoot, caseConfigJson)) {
    if (matchSet.has(f)) return true;
  }
  if (workspaceCheckoutRoot && matchSet.has(foldStoredBoardPath(workspaceCheckoutRoot))) {
    return true;
  }
  if (workspaceLifecycleJson) {
    const lc = parseJsonObject(workspaceLifecycleJson);
    if (
      typeof lc['sourceCheckoutRoot'] === 'string' &&
      lc['sourceCheckoutRoot'].length > 0 &&
      matchSet.has(foldStoredBoardPath(lc['sourceCheckoutRoot']))
    ) {
      return true;
    }
    if (
      typeof lc['worktreeCwd'] === 'string' &&
      lc['worktreeCwd'].length > 0 &&
      matchSet.has(foldStoredBoardPath(lc['worktreeCwd']))
    ) {
      return true;
    }
  }
  return false;
}
