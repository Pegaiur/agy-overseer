// Sidecar 轻量只读 worktree 容量盘点观察器（v4）：基于 workspaces 表（owner_case_id / writer_run_id）统计。
import fs from 'node:fs';
import {
  DEFAULT_WORKTREE_CAPACITY,
  buildHealthWorktreeRetention,
  computeBucketMetrics,
  createEmptyOtherCounts,
  createEmptyProtectedBy,
  isValidWorktreeState,
  makeUnknownWorktreeRetentionItem,
  resolveWorkspaceProtectionFlags,
} from '../shared/worktree-retention.mjs';
import { foldPathForCompare } from '../shared/workspace.mjs';

const DEFAULT_MAX_ROWS = 5_000;
const DEFAULT_PAGE_SIZE = 100;

function checkDirectoryExists(dirPath, fsImpl = fs) {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    return 'unbound';
  }
  try {
    return fsImpl.statSync(dirPath).isDirectory() ? 'available' : 'missing';
  } catch {
    return 'missing';
  }
}

function normalizeRepoKey(rawKey, platform) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (/^git-common:/i.test(trimmed)) {
    return `git-common:${foldPathForCompare(trimmed.slice('git-common:'.length), { platform })}`;
  }
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function makeRootBucketKey(rawRoot, platform) {
  if (typeof rawRoot !== 'string') return null;
  const trimmed = rawRoot.trim();
  if (!trimmed) return null;
  return `root:${foldPathForCompare(trimmed, { platform })}`;
}

function buildNotScannedHealth(capacity = DEFAULT_WORKTREE_CAPACITY) {
  return buildHealthWorktreeRetention({
    coverage: 'not_scanned',
    capacity,
  });
}

function buildUnknownBuffer(capacity = DEFAULT_WORKTREE_CAPACITY) {
  return {
    state: 'unknown',
    capacity,
    present: null,
  };
}

function createEmptySnapshot({ generation = 0, capacity = DEFAULT_WORKTREE_CAPACITY, stale = true } = {}) {
  return {
    generation,
    health: buildNotScannedHealth(capacity),
    itemsByRunId: new Map(),
    itemsByWorkspaceId: new Map(),
    bucketKeysByProjectId: new Map(),
    bucketMetricsByKey: new Map(),
    bucketEntryIdsByKey: new Map(),
    rootToRepoKey: new Map(),
    stale,
  };
}

/**
 * 创建 v4 轻量只读 worktree 容量盘点观察器（对接 store.listWorkspacesForRetention，零写副作用）。
 */
export function createWorktreeRetentionObserver({
  store,
  hasActiveHandle = () => false,
  isDraining = () => false,
  capacity = DEFAULT_WORKTREE_CAPACITY,
  clock = () => Date.now(),
  maxRows = DEFAULT_MAX_ROWS,
  pageSize = DEFAULT_PAGE_SIZE,
  fsImpl = fs,
  platform = process.platform,
} = {}) {
  let generation = 0;
  let disposed = false;
  let activeScanPromise = null;
  let snapshot = createEmptySnapshot({ generation: 0, capacity, stale: true });

  function invalidate() {
    generation += 1;
    snapshot = createEmptySnapshot({ generation, capacity, stale: true });
  }

  function dispose() {
    disposed = true;
    invalidate();
  }

  async function runScan() {
    if (
      disposed ||
      isDraining() ||
      !store ||
      typeof store.listWorkspacesForRetention !== 'function'
    ) {
      return snapshot.health;
    }
    if (activeScanPromise) {
      return activeScanPromise;
    }

    const scanGen = generation;
    let settled = false;
    let task = null;
    task = (async () => {
      try {
        const itemsByRunId = new Map();
        const itemsByWorkspaceId = new Map();
        const availableEntries = [];
        const rootRepoKeyCandidates = new Map();
        const other = createEmptyOtherCounts();
        let cursor = null;
        let scanned = 0;
        let truncated = false;

        while (scanned < maxRows) {
          if (disposed || scanGen !== generation || isDraining()) {
            return snapshot.health;
          }
          const page = await store.listWorkspacesForRetention({
            cursor,
            limit: Math.min(pageSize, maxRows - scanned),
          });
          if (disposed || scanGen !== generation || isDraining()) {
            return snapshot.health;
          }
          const rows = Array.isArray(page?.items) ? page.items : [];
          for (const row of rows) {
            scanned += 1;
            if (!row || row.kind !== 'worktree') {
              continue;
            }
            const wtState = checkDirectoryExists(row.checkoutRoot, fsImpl);
            const prot = resolveWorkspaceProtectionFlags({
              ownerCaseId: row.ownerCaseId,
              ownerCaseState: row.ownerCaseState,
              writerRunId: row.writerRunId,
              writerRunStatus: hasActiveHandle(row.writerRunId) ? 'running' : row.writerRunStatus,
              writerRunReleasedAt: row.writerRunReleasedAt,
            });
            const primary = prot.primaryProtection;

            if (wtState === 'unbound') {
              other.unbound += 1;
              const entry = {
                worktreeState: 'unbound',
                worktreeRetentionItem: makeUnknownWorktreeRetentionItem('unbound'),
                canRevealBucketRank: false,
                bucketKey: null,
              };
              itemsByWorkspaceId.set(row.workspaceId, entry);
              if (row.writerRunId) itemsByRunId.set(row.writerRunId, entry);
              continue;
            }

            if (wtState === 'missing') {
              other.missingOnly += 1;
              const entry = {
                worktreeState: 'missing',
                worktreeRetentionItem: makeUnknownWorktreeRetentionItem('missing'),
                canRevealBucketRank: false,
                bucketKey: null,
              };
              itemsByWorkspaceId.set(row.workspaceId, entry);
              if (row.writerRunId) itemsByRunId.set(row.writerRunId, entry);
              continue;
            }

            const repoKey = normalizeRepoKey(row.repoKey, platform);
            const ownerRootKey = makeRootBucketKey(row.ownerProjectRoot, platform);
            const checkoutRootKey = makeRootBucketKey(row.checkoutRoot, platform);
            const rootKey = ownerRootKey || checkoutRootKey;

            if (!repoKey && !rootKey) {
              other.unattributed += 1;
              const entry = {
                worktreeState: 'available',
                worktreeRetentionItem: null,
                canRevealBucketRank: false,
                bucketKey: null,
              };
              itemsByWorkspaceId.set(row.workspaceId, entry);
              if (row.writerRunId) itemsByRunId.set(row.writerRunId, entry);
              continue;
            }

            if (repoKey && ownerRootKey) {
              let set = rootRepoKeyCandidates.get(ownerRootKey);
              if (!set) {
                set = new Set();
                rootRepoKeyCandidates.set(ownerRootKey, set);
              }
              set.add(repoKey);
            }

            availableEntries.push({
              workspaceId: row.workspaceId,
              writerRunId: row.writerRunId ?? null,
              primaryProtection: primary,
              repoKey,
              rootKey,
              projectId: typeof row.ownerProjectId === 'string' && row.ownerProjectId.trim().length > 0
                ? row.ownerProjectId.trim()
                : null,
            });
          }

          if (!page?.nextCursor || rows.length === 0) {
            break;
          }
          cursor = page.nextCursor;
          if (scanned >= maxRows) {
            truncated = true;
          }
        }

        if (disposed || scanGen !== generation) {
          return snapshot.health;
        }

        const rootToRepoKey = new Map();
        for (const [rk, repoKeys] of rootRepoKeyCandidates.entries()) {
          if (repoKeys.size === 1) {
            rootToRepoKey.set(rk, repoKeys.values().next().value);
          }
        }

        const bucketCounts = new Map();
        const bucketKeysByProjectId = new Map();
        for (const entry of availableEntries) {
          const bucketKey = entry.repoKey || rootToRepoKey.get(entry.rootKey) || entry.rootKey;
          let acc = bucketCounts.get(bucketKey);
          if (!acc) {
            acc = {
              cohortIds: new Set(),
              protectedIds: new Set(),
              protectedBy: createEmptyProtectedBy(),
            };
            bucketCounts.set(bucketKey, acc);
          }
          if (entry.primaryProtection) {
            acc.protectedIds.add(entry.workspaceId);
            acc.protectedBy[entry.primaryProtection] += 1;
          } else {
            acc.cohortIds.add(entry.workspaceId);
          }
          if (entry.projectId) {
            let pidKeys = bucketKeysByProjectId.get(entry.projectId);
            if (!pidKeys) {
              pidKeys = new Set();
              bucketKeysByProjectId.set(entry.projectId, pidKeys);
            }
            pidKeys.add(bucketKey);
          }
          const obsEntry = {
            worktreeState: 'available',
            worktreeRetentionItem: entry.primaryProtection
              ? { group: 'protected', primaryProtection: entry.primaryProtection }
              : { group: 'within', primaryProtection: null },
            canRevealBucketRank: true,
            bucketKey,
          };
          itemsByWorkspaceId.set(entry.workspaceId, obsEntry);
          if (entry.writerRunId) itemsByRunId.set(entry.writerRunId, obsEntry);
        }

        const bucketMetricsByKey = new Map();
        const bucketEntryIdsByKey = new Map();
        const buckets = [];
        for (const [key, acc] of bucketCounts.entries()) {
          const metrics = computeBucketMetrics({
            cohort: acc.cohortIds.size,
            protectedBy: acc.protectedBy,
            capacity,
          });
          bucketMetricsByKey.set(key, metrics);
          bucketEntryIdsByKey.set(key, {
            protectedIds: acc.protectedIds,
            cohortIds: acc.cohortIds,
          });
          buckets.push(metrics);
        }

        const health = truncated
          ? buildHealthWorktreeRetention({
              coverage: 'partial',
              capacity,
              reason: 'budget_exceeded',
              observedBuckets: buckets,
              observedOther: other,
            })
          : buildHealthWorktreeRetention({
              coverage: 'complete',
              capacity,
              buckets,
              other,
            });

        snapshot = {
          generation: scanGen,
          health,
          itemsByRunId,
          itemsByWorkspaceId,
          bucketKeysByProjectId,
          bucketMetricsByKey,
          bucketEntryIdsByKey,
          rootToRepoKey,
          stale: false,
        };
        return health;
      } catch {
        if (!disposed && scanGen === generation) {
          snapshot = {
            ...createEmptySnapshot({ generation: scanGen, capacity, stale: true }),
            health: buildHealthWorktreeRetention({
              coverage: 'unavailable',
              capacity,
              reason: 'scan_failed',
            }),
          };
        }
        return snapshot.health;
      } finally {
        settled = true;
        if (activeScanPromise === task) {
          activeScanPromise = null;
        }
      }
    })();

    if (!settled) {
      activeScanPromise = task;
    }
    return task;
  }

  function triggerScan({ reason: _reason = 'background' } = {}) {
    if (disposed || isDraining() || activeScanPromise) {
      return null;
    }
    const p = runScan();
    void p.catch(() => {});
    return p;
  }

  function getHealthSummary() {
    if (disposed) {
      return buildNotScannedHealth(capacity);
    }
    return snapshot.health;
  }

  function observeWorktree({ runId = null, workspaceId = null }) {
    if (disposed || snapshot.stale) return null;
    const item = (workspaceId && snapshot.itemsByWorkspaceId.get(workspaceId)) ||
      (runId && snapshot.itemsByRunId.get(runId)) ||
      null;
    if (!item || !isValidWorktreeState(item.worktreeState)) return null;
    return {
      worktreeState: item.worktreeState,
      worktreeRetentionItem: item.worktreeRetentionItem ?? null,
      canRevealBucketRank: item.canRevealBucketRank !== false,
    };
  }

  function findWorkspaceById(workspaceId) {
    if (!workspaceId) return null;
    if (typeof store?.getWorkspaceById === 'function') {
      const ws = store.getWorkspaceById(workspaceId);
      if (!ws) return null;
      return {
        id: ws.id ?? ws.workspaceId,
        kind: ws.kind,
        checkoutRoot: ws.checkoutRoot,
      };
    }
    if (typeof store?.listWorkspacesForRetention !== 'function') return null;
    let cursor = null;
    let scanned = 0;
    while (scanned < maxRows) {
      const page = store.listWorkspacesForRetention({
        cursor,
        limit: Math.min(pageSize, maxRows - scanned),
      });
      const rows = Array.isArray(page?.items) ? page.items : [];
      for (const row of rows) {
        scanned += 1;
        if (row && (row.workspaceId === workspaceId || row.id === workspaceId)) {
          return {
            id: row.workspaceId ?? row.id,
            kind: row.kind,
            checkoutRoot: row.checkoutRoot,
          };
        }
      }
      if (!page?.nextCursor || rows.length === 0) break;
      cursor = page.nextCursor;
    }
    return null;
  }

  async function revalidateRun(runId) {
    if (disposed || !store || typeof store.getRun !== 'function') {
      return { applies: false, worktreeState: 'unverified', verifiedWorktreePath: null, otherKind: null };
    }
    const run = store.getRun(runId, { viewer: 'internal_gather' });
    if (!run) {
      return { applies: false, worktreeState: null, verifiedWorktreePath: null, otherKind: null };
    }
    const caseRecord = typeof store.getCase === 'function'
      ? store.getCase(run.caseId, { viewer: 'internal_gather' })
      : null;
    let ws = run.workspaceId
      ? (caseRecord?.workspaces || []).find((w) => w.id === run.workspaceId) ?? null
      : null;
    if (!ws && run.workspaceId) {
      ws = findWorkspaceById(run.workspaceId);
    }
    if (ws && ws.kind !== 'worktree') {
      return { applies: false, worktreeState: null, verifiedWorktreePath: null, otherKind: null };
    }
    const frozenWorktreePath =
      typeof run.binding?.worktree === 'string' && run.binding.worktree.trim().length > 0
        ? run.binding.worktree.trim()
        : null;
    const targetPath = ws?.checkoutRoot ?? frozenWorktreePath;
    if (!targetPath) {
      return { applies: false, worktreeState: null, verifiedWorktreePath: null, otherKind: null };
    }
    const wtState = checkDirectoryExists(targetPath, fsImpl);
    const verifiedPath = wtState === 'available' ? targetPath : null;
    const otherKind = wtState === 'unbound' ? 'unbound' : wtState === 'missing' ? 'missingOnly' : null;
    const cacheWsId = ws?.id ?? run.workspaceId ?? null;
    if (!snapshot.stale) {
      const prev =
        (cacheWsId && snapshot.itemsByWorkspaceId.get(cacheWsId)) ||
        snapshot.itemsByRunId.get(runId) ||
        null;
      const nextRetentionItem =
        wtState === 'available'
          ? (prev?.worktreeRetentionItem ?? makeUnknownWorktreeRetentionItem('available'))
          : makeUnknownWorktreeRetentionItem(wtState);
      const updated = {
        worktreeState: wtState,
        bucketKey: wtState === 'available' ? (prev?.bucketKey ?? null) : null,
        worktreeRetentionItem: nextRetentionItem,
        canRevealBucketRank: wtState === 'available' ? Boolean(prev?.canRevealBucketRank) : false,
      };
      if (cacheWsId) snapshot.itemsByWorkspaceId.set(cacheWsId, updated);
      snapshot.itemsByRunId.set(runId, updated);
    }
    return {
      applies: true,
      worktreeState: wtState,
      verifiedWorktreePath: verifiedPath,
      otherKind,
    };
  }

  function formatBufferFromMetrics(present) {
    if (!Number.isSafeInteger(present) || present < 0) {
      return buildUnknownBuffer(capacity);
    }
    return {
      state: present >= capacity ? 'full' : 'room',
      capacity,
      present,
    };
  }

  function resolveMatchingBucketKeys(input) {
    const matched = new Set();
    const addIfPresent = (key) => {
      if (key && snapshot.bucketMetricsByKey.has(key)) matched.add(key);
    };
    const addRootAndMapped = (rawRoot) => {
      const rootKey = makeRootBucketKey(rawRoot, platform);
      if (!rootKey) return;
      addIfPresent(rootKey);
      const mappedRepo = snapshot.rootToRepoKey.get(rootKey);
      if (mappedRepo) addIfPresent(mappedRepo);
    };

    if (typeof input === 'string') {
      const raw = input.trim();
      if (!raw) return null;
      if (/^git-common:/i.test(raw)) addIfPresent(normalizeRepoKey(raw, platform));
      else if (/^root:/i.test(raw)) addRootAndMapped(raw.slice('root:'.length));
      else {
        addRootAndMapped(raw);
        const byPid = snapshot.bucketKeysByProjectId.get(raw);
        if (byPid) for (const k of byPid) addIfPresent(k);
      }
      return matched;
    }

    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const repoKey = typeof input.repoKey === 'string' && input.repoKey.trim() ? input.repoKey.trim() : null;
      const checkoutRoot = typeof input.checkoutRoot === 'string' && input.checkoutRoot.trim()
        ? input.checkoutRoot.trim()
        : (typeof input.projectRoot === 'string' && input.projectRoot.trim() ? input.projectRoot.trim() : null);
      const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null;
      if (!repoKey && !checkoutRoot && !projectId) return null;
      if (repoKey) addIfPresent(normalizeRepoKey(repoKey, platform));
      if (checkoutRoot) addRootAndMapped(checkoutRoot);
      if (!repoKey && !checkoutRoot && projectId) {
        const byPid = snapshot.bucketKeysByProjectId.get(projectId);
        if (byPid) for (const k of byPid) addIfPresent(k);
      }
      return matched;
    }
    return null;
  }

  function getProjectWorktreeBuffer(projectIdOrTarget) {
    if (disposed || snapshot.stale) {
      return buildUnknownBuffer(capacity);
    }
    const matchedKeys = resolveMatchingBucketKeys(projectIdOrTarget);
    if (matchedKeys === null) return buildUnknownBuffer(capacity);
    if (matchedKeys.size === 0) return { state: 'room', capacity, present: 0 };
    if (matchedKeys.size === 1) {
      const [onlyKey] = matchedKeys;
      return formatBufferFromMetrics(snapshot.bucketMetricsByKey.get(onlyKey)?.present);
    }
    const protectedIds = new Set();
    const cohortIds = new Set();
    for (const key of matchedKeys) {
      const ids = snapshot.bucketEntryIdsByKey.get(key);
      if (!ids) continue;
      for (const id of ids.protectedIds) {
        protectedIds.add(id);
        cohortIds.delete(id);
      }
      for (const id of ids.cohortIds) {
        if (!protectedIds.has(id)) cohortIds.add(id);
      }
    }
    return formatBufferFromMetrics(protectedIds.size + cohortIds.size);
  }

  async function inspectTargetWorktree({ projectId = null, repoKey = null, projectRoot = null } = {}) {
    if (snapshot.stale) {
      await runScan();
    }
    return {
      asOf: clock(),
      targetProjectId: projectId,
      worktreeBuffer: getProjectWorktreeBuffer({
        repoKey: repoKey ?? null,
        checkoutRoot: projectRoot ?? null,
        projectId: projectId ?? null,
      }),
      contacts: [],
      more: false,
    };
  }

  return {
    capacity,
    runScan,
    triggerScan,
    invalidate,
    dispose,
    getHealthSummary,
    getProjectWorktreeBuffer,
    inspectTargetWorktree,
    observeWorktree,
    revalidateRun,
    getActiveScanPromise: () => activeScanPromise,
    getGeneration: () => generation,
  };
}
