// packages/sidecar/src/project-id.ts — 同仓库可读 projectId 生成与既有项目复用

import crypto from 'node:crypto';
import path from 'node:path';
import type { StorePort } from '@ovsr/protocol';
import { foldPathKey, normalizeWinPath } from '@ovsr/platform';

export function deriveProjectId(repoKey: string): string {
  const hash = crypto.createHash('sha256').update(repoKey).digest('hex').slice(0, 12);
  return `proj-${hash}`;
}

function isHashProjectId(projectId: string): boolean {
  return /^proj-/i.test(projectId);
}

function compareTimestampDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return tb - ta;
  }
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

function toProjectSlug(rawPathOrKey: string): string {
  const strippedPrefix = rawPathOrKey.replace(/^[a-z0-9_-]+:/i, '');
  const norm = normalizeWinPath(strippedPrefix).replace(/\/\.git$/i, '');
  const base = path.posix.basename(norm);
  return base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
}

/**
 * 解析目标仓库的 projectId：
 * 1. 显式传入 explicitProjectId 时原样使用；
 * 2. 若既有项目列表中已存在同规范化 projectRoot（忽略斜杠与 Windows 大小写），优先复用非 proj- 的可读 projectId；
 * 3. 全新仓库生成可读 basename slug（如 agy-overseer-next），仅在与其他路径冲突时追加 6 位短 hash 消歧。
 */
export function resolveProjectIdForRepo(params: {
  readonly store: Pick<StorePort, 'listProjects'>;
  readonly repoKey: string;
  readonly projectRoot?: string;
  readonly explicitProjectId?: string;
}): string {
  const { store, repoKey, projectRoot, explicitProjectId } = params;
  if (explicitProjectId) return explicitProjectId;

  const existing = store.listProjects();
  const targetRootFold =
    typeof projectRoot === 'string' && projectRoot.trim().length > 0
      ? foldPathKey(projectRoot)
      : null;

  if (targetRootFold !== null) {
    const matched = existing.filter((p) => {
      const root = typeof p.projectRoot === 'string' ? p.projectRoot.trim() : '';
      return root.length > 0 && foldPathKey(root) === targetRootFold;
    });
    if (matched.length > 0) {
      matched.sort((a, b) => {
        const aHash = isHashProjectId(a.projectId);
        const bHash = isHashProjectId(b.projectId);
        if (aHash !== bHash) return aHash ? 1 : -1;
        const tsCmp = compareTimestampDesc(a.lastUpdatedAt, b.lastUpdatedAt);
        if (tsCmp !== 0) return tsCmp;
        return a.projectId.localeCompare(b.projectId);
      });
      return matched[0]!.projectId;
    }
  }

  const slug = toProjectSlug(projectRoot && projectRoot.trim().length > 0 ? projectRoot : repoKey);
  if (!slug) {
    return deriveProjectId(repoKey);
  }

  const hasConflict = existing.some((p) => {
    if (p.projectId !== slug) return false;
    if (targetRootFold === null) return true;
    const root = typeof p.projectRoot === 'string' ? p.projectRoot.trim() : '';
    return root.length === 0 || foldPathKey(root) !== targetRootFold;
  });
  if (!hasConflict) {
    return slug;
  }

  const shortHash = crypto
    .createHash('sha256')
    .update(targetRootFold ?? repoKey)
    .digest('hex')
    .slice(0, 6);
  return `${slug}-${shortHash}`;
}
