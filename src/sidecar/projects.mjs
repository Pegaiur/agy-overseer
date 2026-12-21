// 工作区解析与历史索引引擎（v3.0）：拆除 projects.json 授权白名单与全部 ACL 依赖，仅保留轻量内存兼容注册表。
import fs from 'node:fs';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { isNetworkPath, normalizeWinPath } from '../shared/paths.mjs';
import {
  allocateUniqueProjectId,
  computeCheckoutKey,
  decodeWorkspaceInputPath,
  deriveProjectIdSlug,
  foldPathForCompare,
  workspaceDisplayName,
} from '../shared/workspace.mjs';
import { assertRelativeSafePath } from '../platform/fs-security.mjs';
import {
  probeGitHead,
  probeGitWorkspace,
  resolveGitExecutable,
} from '../platform/workspace.mjs';

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg']);

function normalizeProjectEntry(projectId, entry, { enforceMapKey = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `项目配置格式非法：${String(projectId)}`);
  }
  if (enforceMapKey) {
    if (typeof projectId !== 'string' || projectId.trim().length === 0 || projectId.trim() !== projectId) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `项目映射键名非法：${String(projectId)}`);
    }
    if (entry.projectId !== undefined) {
      if (typeof entry.projectId !== 'string' || entry.projectId.trim() !== projectId) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `项目配置键名 ${projectId} 与条目 projectId(${String(entry.projectId)}) 不一致。`,
        );
      }
    }
  }
  const id = typeof entry.projectId === 'string' && entry.projectId.trim().length > 0
    ? entry.projectId.trim()
    : projectId;
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'projectId 不能为空。');
  }
  if (
    typeof entry.root !== 'string' ||
    entry.root.trim().length === 0 ||
    entry.root.includes('\0') ||
    isNetworkPath(entry.root) ||
    isNetworkPath(entry.root.trim())
  ) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `项目 ${id} 的根目录非法或位于网络共享路径。`);
  }
  const normRoot = normalizeWinPath(entry.root.trim());
  if (isNetworkPath(normRoot)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `项目 ${id} 的根目录非法或位于网络共享路径。`);
  }

  const normalizedAssets = {};
  if (entry.assets !== undefined) {
    if (!entry.assets || typeof entry.assets !== 'object' || Array.isArray(entry.assets)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `项目 ${id} 的 assets 必须是映射对象。`);
    }
    for (const [assetId, assetDef] of Object.entries(entry.assets)) {
      if (
        !assetDef ||
        typeof assetDef.path !== 'string' ||
        typeof assetDef.mimeType !== 'string' ||
        !ALLOWED_IMAGE_MIMES.has(assetDef.mimeType)
      ) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `项目 ${id} 的图片资产 ${assetId} 仅支持 image/png 或 image/jpeg。`,
        );
      }
      const checked = assertRelativeSafePath(assetDef.path, normRoot);
      normalizedAssets[assetId] = {
        assetId,
        relPath: checked.normalizedRel,
        absPath: checked.resolvedPath,
        mimeType: assetDef.mimeType,
      };
    }
  }

  return {
    projectId: id,
    root: normRoot,
    ...(typeof entry.desktopProjectId === 'string' && entry.desktopProjectId.trim().length > 0
      ? { desktopProjectId: entry.desktopProjectId.trim() }
      : {}),
    assets: normalizedAssets,
  };
}

/**
 * 轻量纯内存项目映射兼容辅助（无 projects.json 授权白名单墙、零 ACL 校验，不阻断任何未注册路径）。
 */
export function createProjectRegistry({ initialProjects = null } = {}) {
  const registry = new Map();
  const seenIds = new Set();

  const rawMap = initialProjects ? (initialProjects.projects ?? initialProjects) : {};

  function registerProject(norm) {
    const keyLower = norm.projectId.toLowerCase();
    if (seenIds.has(keyLower)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `项目映射存在重复 projectId：${norm.projectId}`);
    }
    seenIds.add(keyLower);
    registry.set(norm.projectId, norm);
  }

  if (Array.isArray(rawMap)) {
    for (const item of rawMap) {
      registerProject(normalizeProjectEntry(item?.projectId, item, { enforceMapKey: false }));
    }
  } else if (rawMap && typeof rawMap === 'object') {
    for (const [k, v] of Object.entries(rawMap)) {
      registerProject(normalizeProjectEntry(k, v, { enforceMapKey: true }));
    }
  } else {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'initialProjects 必须为数组或映射对象。');
  }

  return {
    resolve(projectId) {
      if (typeof projectId !== 'string' || !registry.has(projectId)) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到内存项目映射：${String(projectId)}`);
      }
      return registry.get(projectId);
    },

    listIds() {
      return [...registry.keys()];
    },

    resolveAsset(projectId, assetId) {
      const project = this.resolve(projectId);
      if (typeof assetId !== 'string' || !Object.prototype.hasOwnProperty.call(project.assets, assetId)) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `项目 ${projectId} 未登记图片资产：${String(assetId)}`);
      }
      const asset = project.assets[assetId];
      const rechecked = assertRelativeSafePath(asset.relPath, project.root);
      return {
        assetId: asset.assetId,
        absPath: rechecked.resolvedPath,
        mimeType: asset.mimeType,
      };
    },
  };
}

function normalizeHistoryRootKey(rawRoot, platform) {
  const decoded = decodeWorkspaceInputPath(rawRoot, { platform });
  const norm = decoded.ok ? decoded.path : String(rawRoot ?? '').trim();
  return { norm, folded: foldPathForCompare(norm, { platform }) };
}

function compareEarliestRecord(a, b) {
  const aTs = Number.isSafeInteger(a?.earliestCreatedAt) ? a.earliestCreatedAt : Number.MAX_SAFE_INTEGER;
  const bTs = Number.isSafeInteger(b?.earliestCreatedAt) ? b.earliestCreatedAt : Number.MAX_SAFE_INTEGER;
  if (aTs !== bTs) return aTs - bTs;
  const aId = String(a?.earliestId || a?.projectId || '');
  const bId = String(b?.earliestId || b?.projectId || '');
  if (aId < bId) return -1;
  if (aId > bId) return 1;
  return 0;
}

/**
 * 创建 v3.0 工作区解析与历史索引引擎：
 * - 列表展示可走 5s 探测缓存，受理前在事务外强制实时探测；
 * - 聚合 v4 runs/salons 历史工作区（不预占新 ID），按物理根合并多旧 ID、对同旧 ID 异根分配互异短名并保留旧别名；
 * - 歧义反解返回 WORKSPACE_AMBIGUOUS + candidates；缺失目录照常展示历史并标明 available: false。
 */
export function createWorkspaceEngine({
  store = null,
  legacyRegistry = null,
  execGit = null,
  resolveExe = resolveGitExecutable,
  fsImpl = fs,
  platform = process.platform,
  cacheTtlMs = 5_000,
  clock = () => Date.now(),
} = {}) {
  const MAX_PROBE_CACHE_SIZE = 256;
  const probeCache = new Map();

  function probe(rawDir, { useCache = false } = {}) {
    if (probeCache.size >= MAX_PROBE_CACHE_SIZE) {
      const oldestKey = probeCache.keys().next().value;
      if (oldestKey !== undefined) probeCache.delete(oldestKey);
    }
    return probeGitWorkspace(rawDir, {
      execGit,
      resolveExe,
      fsImpl,
      platform,
      useCache,
      cache: probeCache,
      cacheTtlMs,
      now: clock,
    });
  }

  function probeHead(cwd) {
    return probeGitHead(cwd, { execGit, resolveExe });
  }

  function invalidateCache() {
    probeCache.clear();
  }

  async function buildWorkspaceGroups({ useCache = true } = {}) {
    const rawRows =
      store && typeof store.listWorkspaceHistory === 'function'
        ? store.listWorkspaceHistory()
        : [];

    // 1) 按物理根（存在目录取 realpath/Git checkoutRoot，已移走目录按规范化 project_root）聚合
    const groupsByRootKey = new Map();
    const probedByRawRoot = new Map();

    for (const row of rawRows) {
      if (!row || typeof row.projectRoot !== 'string' || !row.projectRoot.trim()) continue;
      const { norm: normRawRoot, folded: rawFolded } = normalizeHistoryRootKey(row.projectRoot, platform);
      let probeInfo = probedByRawRoot.get(rawFolded);
      if (!probeInfo) {
        const res = await probe(normRawRoot, { useCache });
        probeInfo = res.ok
          ? {
              available: true,
              cwd: res.cwd,
              cwdRel: res.cwdRel,
              checkoutRoot: res.checkoutRoot,
              checkoutKey: res.checkoutKey,
              repoKey: res.repoKey,
              gitState: res.gitState,
              gitProbeAnchor: res.gitProbeAnchor ?? null,
            }
          : {
              available: false,
              cwd: normRawRoot,
              cwdRel: '',
              checkoutRoot: normRawRoot,
              checkoutKey: computeCheckoutKey(normRawRoot, { isGit: false, platform }),
              repoKey: null,
              gitState: 'none',
              gitProbeAnchor: null,
            };
        probedByRawRoot.set(rawFolded, probeInfo);
      }

      const rootFolded = foldPathForCompare(probeInfo.checkoutRoot, { platform });
      let group = groupsByRootKey.get(rootFolded);
      if (!group) {
        group = {
          rootFolded,
          checkoutRoot: probeInfo.checkoutRoot,
          cwd: probeInfo.checkoutRoot,
          cwdRel: '',
          checkoutKey: probeInfo.checkoutKey,
          repoKey: probeInfo.repoKey,
          gitState: probeInfo.gitState,
          gitProbeAnchor: probeInfo.gitProbeAnchor,
          available: probeInfo.available,
          legacyIdEntries: new Map(),
          activeRuns: 0,
          activeCases: 0,
          waitingCases: 0,
          lastActiveAt: null,
          earliestCreatedAt: Number.MAX_SAFE_INTEGER,
          earliestId: '',
        };
        groupsByRootKey.set(rootFolded, group);
      }

      const pid = typeof row.projectId === 'string' && row.projectId.trim() ? row.projectId.trim() : null;
      if (pid) {
        const pidLower = pid.toLowerCase();
        const prev = group.legacyIdEntries.get(pidLower);
        const rowCreated = Number.isSafeInteger(row.earliestCreatedAt) ? row.earliestCreatedAt : Number.MAX_SAFE_INTEGER;
        const rowId = String(row.earliestId || '');
        const dirs = prev?.dirs ? prev.dirs : new Map();
        const entryDir = probeInfo.cwd || normRawRoot;
        const entryDirFolded = foldPathForCompare(entryDir, { platform });
        if (!dirs.has(entryDirFolded)) {
          dirs.set(entryDirFolded, entryDir);
        }
        const isEarlier =
          !prev ||
          rowCreated < prev.earliestCreatedAt ||
          (rowCreated === prev.earliestCreatedAt && rowId < prev.earliestId);
        group.legacyIdEntries.set(pidLower, {
          id: isEarlier ? pid : prev.id,
          earliestCreatedAt: isEarlier ? rowCreated : prev.earliestCreatedAt,
          earliestId: isEarlier ? rowId : prev.earliestId,
          dirs,
        });
      }

      group.activeRuns += Number(row.activeRuns || 0);
      group.activeCases += Number(row.activeCases || 0);
      group.waitingCases += Number(row.waitingCases || 0);
      if (Number.isSafeInteger(row.lastActiveAt)) {
        group.lastActiveAt = group.lastActiveAt === null
          ? row.lastActiveAt
          : Math.max(group.lastActiveAt, row.lastActiveAt);
      }
      if (
        Number.isSafeInteger(row.earliestCreatedAt) &&
        (row.earliestCreatedAt < group.earliestCreatedAt ||
          (row.earliestCreatedAt === group.earliestCreatedAt && String(row.earliestId || '') < group.earliestId))
      ) {
        group.earliestCreatedAt = row.earliestCreatedAt;
        group.earliestId = String(row.earliestId || '');
      }
    }

    // 2) 为每组选取主历史 ID；若同一旧 ID 指向多个异根，分配互异短名并保留旧别名
    const groups = Array.from(groupsByRootKey.values()).sort(compareEarliestRecord);
    const idToGroups = new Map();
    const allKnownIdsLower = new Set();

    for (const group of groups) {
      const sortedLegacy = Array.from(group.legacyIdEntries.values()).sort(compareEarliestRecord);
      group.canonicalLegacyId = sortedLegacy[0]?.id ?? null;
      group.allLegacyIds = sortedLegacy.map((item) => item.id);
      for (const id of group.allLegacyIds) {
        const lower = id.toLowerCase();
        allKnownIdsLower.add(lower);
        const list = idToGroups.get(lower);
        if (list) list.push(group);
        else idToGroups.set(lower, [group]);
      }
    }

    const assignedDisplayIdsLower = new Set();
    for (const group of groups) {
      const preferred = group.canonicalLegacyId || deriveProjectIdSlug(group.checkoutRoot, { platform });
      const preferredLower = preferred.toLowerCase();
      const collisionGroups = idToGroups.get(preferredLower) || [];
      const isAmbiguousAcrossRoots = collisionGroups.length > 1;
      const alreadyTaken = assignedDisplayIdsLower.has(preferredLower);

      if (!alreadyTaken && (!isAmbiguousAcrossRoots || collisionGroups[0] === group)) {
        group.projectId = preferred;
        assignedDisplayIdsLower.add(preferredLower);
      } else {
        const reserved = new Set([...allKnownIdsLower, ...assignedDisplayIdsLower]);
        const uniqueId = allocateUniqueProjectId(preferred, reserved);
        group.projectId = uniqueId;
        assignedDisplayIdsLower.add(uniqueId.toLowerCase());
      }

      const aliasSet = new Set();
      for (const legacyId of group.allLegacyIds) {
        if (legacyId.toLowerCase() !== group.projectId.toLowerCase()) {
          aliasSet.add(legacyId);
        }
      }
      group.legacyAliases = [...aliasSet];
      group.ambiguousLegacyIds = group.allLegacyIds.filter(
        (id) => (idToGroups.get(id.toLowerCase())?.length || 0) > 1,
      );
      group.displayName = workspaceDisplayName(group.checkoutRoot, { platform });
    }

    return { groups, idToGroups };
  }

  function findLegacyRegistryEntry(projectId) {
    if (!legacyRegistry || typeof legacyRegistry.resolve !== 'function') return null;
    try {
      return legacyRegistry.resolve(projectId);
    } catch {
      return null;
    }
  }

  return {
    probe,
    probeHead,
    invalidateCache,

    async resolveWorkspace({
      projectPath = undefined,
      projectId = undefined,
      sessionRoot = null,
      requireTarget = true,
      useCache = false,
    } = {}) {
      if (projectPath !== undefined && projectId !== undefined) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'projectPath 与 projectId 不能同时传入。');
      }

      // 优先级 1a：显式 projectPath（目录不存在直接报错，绝不回落到会话根）
      if (projectPath !== undefined) {
        const res = await probe(projectPath, { useCache });
        if (!res.ok) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, res.message || `工作区目录不可用：${String(projectPath)}`);
        }
        return {
          ...res,
          explicitTarget: true,
          requestedProjectId: null,
          source: 'explicit_path',
        };
      }

      // 优先级 1b：兼容显式旧 projectId（多根歧义必返 WORKSPACE_AMBIGUOUS + candidates）
      if (projectId !== undefined) {
        const targetId = String(projectId).trim();
        const targetLower = targetId.toLowerCase();

        const { groups, idToGroups } = await buildWorkspaceGroups({ useCache: false });
        const matchedGroups = idToGroups.get(targetLower) || [];
        const displayMatched = groups.filter((g) => g.projectId.toLowerCase() === targetLower);
        const combined = new Map();
        for (const g of [...matchedGroups, ...displayMatched]) {
          combined.set(g.rootFolded, g);
        }
        const candidates = Array.from(combined.values());
        if (candidates.length > 1) {
          throw new ContractError(
            ERROR_CODES.WORKSPACE_AMBIGUOUS,
            `projectId "${targetId}" 曾对应多个不同工作区，请显式传入 projectPath 指定目标目录。`,
            {
              projectId: targetId,
              candidates: candidates.map((c) => ({
                projectId: c.projectId,
                checkoutRoot: c.checkoutRoot,
                displayName: c.displayName,
                available: c.available,
              })),
            },
          );
        }
        if (candidates.length === 1) {
          const hit = candidates[0];
          const legacyEntry = hit.legacyIdEntries?.get(targetLower) || null;
          const recordedDirs = legacyEntry?.dirs ? Array.from(legacyEntry.dirs.values()) : [];
          if (recordedDirs.length > 1) {
            throw new ContractError(
              ERROR_CODES.WORKSPACE_AMBIGUOUS,
              `projectId "${targetId}" 曾对应同一仓库下的多个子目录，请显式传入 projectPath 指定目标目录。`,
              {
                projectId: targetId,
                candidates: recordedDirs.map((dirPath) => ({
                  projectId: hit.projectId,
                  checkoutRoot: hit.checkoutRoot,
                  cwd: dirPath,
                  displayName: workspaceDisplayName(dirPath, { platform }),
                  available: hit.available,
                })),
              },
            );
          }
          const targetDir = recordedDirs.length === 1 ? recordedDirs[0] : (hit.cwd || hit.checkoutRoot);
          const res = await probe(targetDir, { useCache });
          if (!res.ok) {
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              res.message || `历史工作区目录已不可用：${targetDir}`,
            );
          }
          return {
            ...res,
            explicitTarget: true,
            requestedProjectId: targetId,
            resolvedProjectId: hit.projectId,
            source: 'legacy_project_id',
          };
        }

        const regEntry = findLegacyRegistryEntry(targetId);
        if (regEntry?.root) {
          const res = await probe(regEntry.root, { useCache });
          if (!res.ok) {
            throw new ContractError(ERROR_CODES.INVALID_INPUT, res.message || `项目目录不可用：${regEntry.root}`);
          }
          return {
            ...res,
            explicitTarget: true,
            requestedProjectId: regEntry.projectId || targetId,
            resolvedProjectId: regEntry.projectId || targetId,
            source: 'legacy_registry',
          };
        }

        throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到对应工作区的 projectId：${targetId}`);
      }

      // 优先级 2：会话根（若由调用方传入）
      if (typeof sessionRoot === 'string' && sessionRoot.trim().length > 0) {
        const res = await probe(sessionRoot, { useCache });
        if (!res.ok) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, res.message || `会话工作区目录不可用：${sessionRoot}`);
        }
        return {
          ...res,
          explicitTarget: false,
          requestedProjectId: null,
          source: 'session_root',
        };
      }

      // 优先级 3：无可用工作区 -> 返回 WORKSPACE_REQUIRED
      if (requireTarget) {
        const { groups } = await buildWorkspaceGroups({ useCache: true });
        throw new ContractError(
          ERROR_CODES.WORKSPACE_REQUIRED,
          '缺少当前工作区路径，请传入 projectPath 绝对目录后同号重试。',
          {
            reason: 'missing_workspace',
            candidates: groups.slice(0, 8).map((g) => ({
              projectId: g.projectId,
              checkoutRoot: g.checkoutRoot,
              displayName: g.displayName,
              available: g.available,
            })),
            accepted: false,
          },
        );
      }

      return null;
    },

    async listWorkspaces({ focusPath = null, useCache = true } = {}) {
      const { groups } = await buildWorkspaceGroups({ useCache });
      const items = groups.map((g) => ({
        projectId: g.projectId,
        checkoutRoot: g.checkoutRoot,
        displayName: g.displayName,
        activeRuns: g.activeRuns,
        activeCases: g.activeCases,
        waitingCases: g.waitingCases,
        lastActiveAt: g.lastActiveAt,
        cwd: g.cwd,
        cwdRel: g.cwdRel,
        checkoutKey: g.checkoutKey,
        repoKey: g.repoKey,
        gitState: g.gitState,
        available: g.available,
        legacyAliases: g.legacyAliases,
        ...(g.ambiguousLegacyIds.length > 0 ? { ambiguousLegacyIds: g.ambiguousLegacyIds } : {}),
        isFocused: false,
      }));

      if (typeof focusPath === 'string' && focusPath.trim().length > 0) {
        const focused = await probe(focusPath, { useCache });
        if (focused.ok) {
          const focusFolded = foldPathForCompare(focused.checkoutRoot, { platform });
          const existing = items.find(
            (item) => foldPathForCompare(item.checkoutRoot, { platform }) === focusFolded,
          );
          if (existing) {
            existing.isFocused = true;
            existing.cwd = focused.cwd;
            existing.cwdRel = focused.cwdRel;
          } else {
            // 未派发过的当前目录仅展示路径与目录名，查询绝不预占 ID
            items.unshift({
              projectId: null,
              checkoutRoot: focused.checkoutRoot,
              displayName: workspaceDisplayName(focused.checkoutRoot, { platform }),
              activeRuns: 0,
              activeCases: 0,
              waitingCases: 0,
              lastActiveAt: null,
              cwd: focused.cwd,
              cwdRel: focused.cwdRel,
              checkoutKey: focused.checkoutKey,
              repoKey: focused.repoKey,
              gitState: focused.gitState,
              available: true,
              legacyAliases: [],
              isFocused: true,
            });
          }
        }
      }

      return items;
    },
  };
}
