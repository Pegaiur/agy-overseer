// packages/sidecar/src/project-id.ts — 同仓库可读 projectId 生成与既有项目复用

import crypto from 'node:crypto';
import path from 'node:path';
import type { StorePort, WorkspaceSnapshotPort } from '@ovsr/protocol';
import { foldPathKey, normalizeWinPath } from '@ovsr/platform';
import type { StoreHandle } from '@ovsr/store';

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

/** 折叠跨版本仓库身份键（git-common: 与 git: 归一，统一斜杠与 Windows 大小写）。 */
export function normalizeRepoIdentity(rawRepoKey: string): string {
  const trimmed = rawRepoKey.trim();
  const match = /^([a-z0-9_-]+):(.*)$/i.exec(trimmed);
  if (match) {
    const rawPrefix = match[1]!.toLowerCase();
    const prefix = rawPrefix === 'git-common' ? 'git' : rawPrefix;
    return `${prefix}:${foldPathKey(match[2]!)}`;
  }
  return foldPathKey(trimmed);
}

function toProjectSlug(rawPathOrKey: string): string {
  const strippedPrefix = rawPathOrKey.trim().replace(/^(?:git-common|git|dir|direct):/i, '');
  const norm = normalizeWinPath(strippedPrefix).replace(/\/\.git$/i, '');
  if (/^[a-zA-Z]:\/$/.test(norm) || norm === '/') {
    return '';
  }
  const base = path.posix.basename(norm);
  return base
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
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

/** 收集同规范化仓库路径下全部历史与当前 projectId 别名（含旧版 hash ID），供 reuse 校验接受合并项。 */
export function collectRepoProjectIdAliases(params: {
  readonly store: Pick<StorePort, 'listProjects'>;
  readonly repoKey: string;
  readonly projectRoot?: string;
}): ReadonlySet<string> {
  const aliases = new Set<string>();
  const canonical = resolveProjectIdForRepo(params);
  aliases.add(canonical);
  const targetRootFold =
    typeof params.projectRoot === 'string' && params.projectRoot.trim().length > 0
      ? foldPathKey(params.projectRoot)
      : null;
  if (targetRootFold !== null) {
    for (const p of params.store.listProjects()) {
      const root = typeof p.projectRoot === 'string' ? p.projectRoot.trim() : '';
      if (root.length > 0 && foldPathKey(root) === targetRootFold) {
        aliases.add(p.projectId);
      }
    }
  }
  return aliases;
}

/**
 * 为 reuse 场景解析工作区的来源检出根（优先持久化 lifecycle.sourceCheckoutRoot；
 * 若旧版 v4.4.x worktree 缺失该字段，仅从可确定归属的 ownerCaseId / 历史 direct 工作区 / 关联项目根恢复，严禁放松跨仓拦截）。
 */
export function resolveReuseWorkspaceSourceRoot(params: {
  readonly store: StorePort;
  readonly workspace: WorkspaceSnapshotPort;
}): string {
  const { store, workspace: ws } = params;
  const persisted =
    typeof ws.lifecycle['sourceCheckoutRoot'] === 'string'
      ? ws.lifecycle['sourceCheckoutRoot'].trim()
      : '';
  if (persisted.length > 0) return persisted;
  if (ws.kind !== 'worktree') return ws.checkoutRoot;

  const wtFold = foldPathKey(ws.checkoutRoot);
  const fullStore = store as Partial<StoreHandle>;
  if (ws.ownerCaseId) {
    let ownerRoot = '';
    if (typeof fullStore.queryCaseDetail === 'function') {
      const detail = fullStore.queryCaseDetail(ws.ownerCaseId, { viewer: 'internal_gather', limit: 1 });
      const wsCfg = detail?.config['workspace'];
      if (wsCfg && typeof wsCfg === 'object' && !Array.isArray(wsCfg)) {
        const cfgRoot = (wsCfg as Record<string, unknown>)['checkoutRoot'];
        if (typeof cfgRoot === 'string' && cfgRoot.trim().length > 0) {
          ownerRoot = cfgRoot.trim();
        }
      }
      if (!ownerRoot && detail?.projectRoot) {
        ownerRoot = detail.projectRoot.trim();
      }
    }
    if (!ownerRoot) {
      ownerRoot = store.queryCaseStatus(ws.ownerCaseId)?.projectRoot?.trim() ?? '';
    }
    if (ownerRoot.length > 0 && foldPathKey(ownerRoot) !== wtFold) {
      return ownerRoot;
    }
  }

  const targetRepoNorm = normalizeRepoIdentity(ws.repoKey);
  if (typeof fullStore.listBoardWorkspaces === 'function') {
    const directMatches = new Map<string, string>();
    for (const candidate of fullStore.listBoardWorkspaces()) {
      if (candidate.kind !== 'direct') continue;
      if (normalizeRepoIdentity(candidate.repoKey) !== targetRepoNorm) continue;
      const root = candidate.checkoutRoot.trim();
      if (!root) continue;
      const folded = foldPathKey(root);
      if (folded !== wtFold && !directMatches.has(folded)) {
        directMatches.set(folded, root);
      }
    }
    if (directMatches.size === 1) {
      return [...directMatches.values()][0]!;
    }
  }

  const repoPathMatch = /^(?:git-common|git):(.+)$/i.exec(ws.repoKey.trim());
  if (repoPathMatch) {
    const normCommon = normalizeWinPath(repoPathMatch[1]!);
    if (/\/\.git$/i.test(normCommon)) {
      const derivedRepoRoot = normCommon.replace(/\/\.git$/i, '');
      const candidateRootFold = foldPathKey(derivedRepoRoot);
      if (candidateRootFold !== wtFold) {
        let hasSubdirMatch = false;
        for (const proj of store.listProjects()) {
          const root = typeof proj.projectRoot === 'string' ? proj.projectRoot.trim() : '';
          if (!root) continue;
          const projFold = foldPathKey(root);
          if (projFold === candidateRootFold) {
            return root;
          }
          if (projFold.startsWith(`${candidateRootFold}/`)) {
            hasSubdirMatch = true;
          }
        }
        if (hasSubdirMatch) {
          return derivedRepoRoot;
        }
      }
    }
  }

  return ws.checkoutRoot;
}
