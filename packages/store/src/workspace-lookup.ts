// packages/store/src/workspace-lookup.ts — 跨版本工作区路径归一化复用、事务外预解析与项目汇总合并

import type { WorkspaceKind, WorkspaceProbeResult } from '@ovsr/protocol';
import {
  foldFrozenCwdKey,
  foldPathKey,
  isNativeAbsoluteLocalPath,
  normalizeWinPath,
  realpathSafe,
  type RealpathResolver,
} from '@ovsr/platform';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import type { ProjectSummaryView } from './queries-types.ts';

/** 写锁/归属有效期内冻结于 workspaces.lifecycle_json 的物理检出身份键（严禁在持锁期覆写）。 */
export const LOCKED_PHYSICAL_LIFECYCLE_KEYS = [
  'lockedPhysicalCheckoutRoot',
  'lockedPhysicalCheckoutKey',
  'lockedPhysicalAnchor',
] as const;

export interface MatchedWorkspaceRow {
  readonly id: string;
  readonly checkout_key: string;
  readonly checkout_root: string;
  readonly owner_case_id: string | null;
  readonly writer_run_id: string | null;
  readonly lifecycle_json: string;
  readonly kind?: WorkspaceKind;
}

/** 冻结于 runs.input_json.expectedLockedCheckout 的产生期 t0 物理检出归属快照。 */
export interface FrozenPhysicalCheckout {
  readonly checkoutRoot: string;
  readonly checkoutKey: string;
  readonly sourceCheckoutRoot?: string;
}

/** 冻结于 workspaces.lifecycle_json 的锁期 t0 物理身份快照。 */
export interface FrozenPhysicalLockSnapshot {
  readonly lockedPhysicalCheckoutRoot: string;
  readonly lockedPhysicalCheckoutKey: string;
  readonly lockedPhysicalAnchor?: string;
  readonly sourceCheckoutRoot?: string;
}

export interface PreResolveWorkspaceAliasesOptions {
  readonly targetWorkspace?: Pick<
    WorkspaceProbeResult,
    'checkoutKey' | 'checkoutRoot' | 'gitProbeAnchor'
  >;
  readonly targetSourceCheckoutRoot?: string | null;
  readonly workspaceIds?: readonly string[];
  readonly requestId?: string;
  readonly extraPaths?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly resolveReal?: RealpathResolver;
}

export interface PreResolvedWorkspaceAliases {
  /** 原始路径 / 词法折叠键 -> 物理折叠键（foldFrozenCwdKey 结果），事务内纯 Map 查询零 fs.* I/O。 */
  readonly pathAliases: ReadonlyMap<string, string>;
  /** 原始路径 / 词法折叠键 -> 规范物理根（normalizeWinPath(realpathSafe(...))），事务内零 fs.* I/O。 */
  readonly physicalRoots: ReadonlyMap<string, string>;
  /** 事务前已按 workspaceId 预解析的现有工作区 t0 物理快照（已持锁行优先保留既定冻结快照）。 */
  readonly workspaceSnapshots: ReadonlyMap<string, FrozenPhysicalLockSnapshot>;
  /** 本次写操作目标工作区的 t0 物理快照（传入 targetWorkspace 时存在）。 */
  readonly targetSnapshot?: FrozenPhysicalLockSnapshot;
  /** 若 requestId 对应控制帖在事务前已存在，其 payload.frozenCwd 的预解析物理折叠键。 */
  readonly requestStoredFrozenCwd?: string;
  readonly platform: NodeJS.Platform;
}

const WORKSPACE_KEY_PREFIX_RE = /^([a-z][a-z0-9_-]+):(.*)$/i;

function readNonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 折叠带前缀的 checkoutKey（如 git:W:\repo 与 git:w:/repo 归一到相同比对键，2+ 字符前缀防误切 Windows 盘符 C:）。 */
export function foldWorkspaceKey(
  rawKey: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = rawKey.trim();
  const match = WORKSPACE_KEY_PREFIX_RE.exec(trimmed);
  if (match) {
    const prefix = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    return rest.length > 0 ? `${prefix}:${foldPathKey(rest, platform)}` : `${prefix}:`;
  }
  return foldPathKey(trimmed, platform);
}

/** 从 workspaces.lifecycle_json 提取已冻结的锁期 t0 物理快照（纯内存解析，零 fs.* I/O）。 */
export function extractLockedPhysicalSnapshot(
  lifecycleJsonOrObj: string | Readonly<Record<string, unknown>> | null | undefined,
): FrozenPhysicalLockSnapshot | null {
  if (!lifecycleJsonOrObj) return null;
  const lc =
    typeof lifecycleJsonOrObj === 'string'
      ? parseJsonObject(lifecycleJsonOrObj)
      : lifecycleJsonOrObj;
  const root = readNonEmptyStr(lc['lockedPhysicalCheckoutRoot']);
  const key = readNonEmptyStr(lc['lockedPhysicalCheckoutKey']);
  if (!root || !key) return null;
  const anchor = readNonEmptyStr(lc['lockedPhysicalAnchor']);
  return {
    lockedPhysicalCheckoutRoot: root,
    lockedPhysicalCheckoutKey: key,
    ...(anchor ? { lockedPhysicalAnchor: anchor } : {}),
  };
}

/** 从 runs.input_json 提取已冻结的交付产生期 t0 物理检出归属（纯内存解析，零 fs.* I/O）。 */
export function extractRunExpectedLockedCheckout(
  inputJsonOrObj: string | Readonly<Record<string, unknown>> | null | undefined,
): FrozenPhysicalCheckout | null {
  if (!inputJsonOrObj) return null;
  const inp =
    typeof inputJsonOrObj === 'string'
      ? parseJsonObject(inputJsonOrObj)
      : inputJsonOrObj;
  const raw = inp['expectedLockedCheckout'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Readonly<Record<string, unknown>>;
  const checkoutRoot = readNonEmptyStr(rec['checkoutRoot']);
  const checkoutKey = readNonEmptyStr(rec['checkoutKey']);
  if (!checkoutRoot || !checkoutKey) return null;
  const sourceCheckoutRoot = readNonEmptyStr(rec['sourceCheckoutRoot']);
  return {
    checkoutRoot,
    checkoutKey,
    ...(sourceCheckoutRoot ? { sourceCheckoutRoot } : {}),
  };
}

/** 事务内纯内存查表解析路径的物理折叠键（命中 pathAliases 则返回预解析结果，否则回退纯词法 foldPathKey，零 fs.* I/O）。 */
export function lookupFoldedPathInTx(
  rawPath: string,
  preResolved?: PreResolvedWorkspaceAliases,
  platform: NodeJS.Platform = preResolved?.platform ?? process.platform,
): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return '';
  if (preResolved) {
    const direct = preResolved.pathAliases.get(trimmed);
    if (direct !== undefined) return direct;
    const lexKey = foldPathKey(trimmed, platform);
    const byLex = preResolved.pathAliases.get(lexKey);
    if (byLex !== undefined) return byLex;
    return lexKey;
  }
  return foldPathKey(trimmed, platform);
}

/** 事务内纯内存查表解析规范物理根（命中 physicalRoots 则返回预解析结果，否则回退纯词法 normalizeWinPath，零 fs.* I/O）。 */
export function lookupPhysicalRootInTx(
  rawPath: string,
  preResolved?: PreResolvedWorkspaceAliases,
  platform: NodeJS.Platform = preResolved?.platform ?? process.platform,
): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return '';
  if (preResolved) {
    const direct = preResolved.physicalRoots.get(trimmed);
    if (direct !== undefined) return direct;
    const lexKey = foldPathKey(trimmed, platform);
    const byLex = preResolved.physicalRoots.get(lexKey);
    if (byLex !== undefined) return byLex;
  }
  return normalizeWinPath(trimmed);
}

/** 事务内纯内存查表解析带前缀工作区键（如 git:/dir:，零 fs.* I/O）。 */
export function lookupFoldedWorkspaceKeyInTx(
  rawKey: string,
  preResolved?: PreResolvedWorkspaceAliases,
  platform: NodeJS.Platform = preResolved?.platform ?? process.platform,
): string {
  const trimmed = rawKey.trim();
  const match = WORKSPACE_KEY_PREFIX_RE.exec(trimmed);
  if (match) {
    const prefix = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    return rest.length > 0
      ? `${prefix}:${lookupFoldedPathInTx(rest, preResolved, platform)}`
      : `${prefix}:`;
  }
  return lookupFoldedPathInTx(trimmed, preResolved, platform);
}

/** 事务内解析既有幂等控制帖 storedPayload['frozenCwd']（优先消费事务前预解析结果，严禁事务内调用 realpath）。 */
export function resolveStoredFrozenCwdInTx(
  rawStoredCwd: string,
  preResolved?: PreResolvedWorkspaceAliases,
  platform: NodeJS.Platform = preResolved?.platform ?? process.platform,
): string {
  const trimmed = rawStoredCwd.trim();
  if (trimmed.length === 0) return '';
  if (preResolved) {
    const fromAlias = preResolved.pathAliases.get(trimmed);
    if (fromAlias !== undefined) return fromAlias;
    const lexKey = foldPathKey(trimmed, platform);
    const byLex = preResolved.pathAliases.get(lexKey);
    if (byLex !== undefined) return byLex;
    if (preResolved.requestStoredFrozenCwd !== undefined) {
      return preResolved.requestStoredFrozenCwd;
    }
    return lexKey;
  }
  return foldPathKey(trimmed, platform);
}

/** 事务内纯内存构造 Run 产生期不可变 t0 物理检出归属（仅延续本案持锁/归属行的 lockedPhysical*，绝不被他案写锁覆盖）。 */
export function resolveExpectedLockedCheckoutInTx(params: {
  readonly workspaceRow: MatchedWorkspaceRow;
  readonly workspaceKind?: WorkspaceKind;
  readonly currentCaseId?: string;
  readonly preResolved?: PreResolvedWorkspaceAliases;
  readonly preferTargetSnapshot?: boolean;
  readonly fallbackFrozen?: FrozenPhysicalCheckout | null;
}): FrozenPhysicalCheckout {
  const { workspaceRow, currentCaseId, preResolved, preferTargetSnapshot, fallbackFrozen } = params;
  const platform = preResolved?.platform ?? process.platform;
  const effectiveKind: WorkspaceKind =
    params.workspaceKind ?? (workspaceRow.kind === 'worktree' ? 'worktree' : 'direct');
  const lc = parseJsonObject(workspaceRow.lifecycle_json);
  const isHeldByCurrentCase =
    currentCaseId !== undefined
      ? workspaceRow.owner_case_id === currentCaseId
      : workspaceRow.writer_run_id !== null || workspaceRow.owner_case_id !== null;
  const isHeldByOtherCase =
    currentCaseId !== undefined &&
    (workspaceRow.owner_case_id !== null || workspaceRow.writer_run_id !== null) &&
    workspaceRow.owner_case_id !== currentCaseId;
  const existingFrozen = isHeldByCurrentCase ? extractLockedPhysicalSnapshot(lc) : null;
  const wsSnap = !isHeldByOtherCase ? preResolved?.workspaceSnapshots.get(workspaceRow.id) : undefined;
  const targetSnap = preferTargetSnapshot ? preResolved?.targetSnapshot : undefined;

  let checkoutRoot: string;
  let checkoutKey: string;
  if (existingFrozen) {
    checkoutRoot = existingFrozen.lockedPhysicalCheckoutRoot;
    checkoutKey = existingFrozen.lockedPhysicalCheckoutKey;
  } else if (fallbackFrozen) {
    checkoutRoot = fallbackFrozen.checkoutRoot;
    checkoutKey = fallbackFrozen.checkoutKey;
  } else if (targetSnap) {
    checkoutRoot = targetSnap.lockedPhysicalCheckoutRoot;
    checkoutKey = targetSnap.lockedPhysicalCheckoutKey;
  } else if (wsSnap) {
    checkoutRoot = wsSnap.lockedPhysicalCheckoutRoot;
    checkoutKey = wsSnap.lockedPhysicalCheckoutKey;
  } else {
    checkoutRoot = lookupPhysicalRootInTx(workspaceRow.checkout_root, preResolved, platform);
    checkoutKey = lookupFoldedWorkspaceKeyInTx(workspaceRow.checkout_key, preResolved, platform);
  }

  let sourceCheckoutRoot: string | undefined;
  if (effectiveKind === 'worktree') {
    const rawLcSource = readNonEmptyStr(lc['sourceCheckoutRoot']);
    sourceCheckoutRoot =
      fallbackFrozen?.sourceCheckoutRoot ??
      targetSnap?.sourceCheckoutRoot ??
      wsSnap?.sourceCheckoutRoot ??
      preResolved?.targetSnapshot?.sourceCheckoutRoot ??
      (rawLcSource ? lookupPhysicalRootInTx(rawLcSource, preResolved, platform) : undefined);
  }

  return {
    checkoutRoot,
    checkoutKey,
    ...(sourceCheckoutRoot ? { sourceCheckoutRoot } : {}),
  };
}

function buildPhysicalLockSnapshotWithRecorder(
  input: {
    readonly checkoutKey: string;
    readonly checkoutRoot: string;
    readonly gitProbeAnchor?: string;
    readonly sourceCheckoutRoot?: string;
  },
  recordPath: (raw: string) => { readonly physicalRoot: string; readonly foldedKey: string },
): FrozenPhysicalLockSnapshot {
  const rootRes = recordPath(input.checkoutRoot);
  const keyTrimmed = input.checkoutKey.trim();
  const keyMatch = WORKSPACE_KEY_PREFIX_RE.exec(keyTrimmed);
  let lockedPhysicalCheckoutKey: string;
  if (keyMatch) {
    const prefix = keyMatch[1]!.toLowerCase();
    const rest = keyMatch[2]!.trim();
    lockedPhysicalCheckoutKey =
      rest.length > 0 ? `${prefix}:${recordPath(rest).foldedKey}` : `${prefix}:`;
  } else {
    lockedPhysicalCheckoutKey = recordPath(keyTrimmed).foldedKey;
  }

  const anchorTrimmed = readNonEmptyStr(input.gitProbeAnchor);
  const lockedPhysicalAnchor = anchorTrimmed ? recordPath(anchorTrimmed).foldedKey : undefined;

  const srcTrimmed = readNonEmptyStr(input.sourceCheckoutRoot);
  const sourceCheckoutRoot = srcTrimmed ? recordPath(srcTrimmed).physicalRoot : undefined;

  return {
    lockedPhysicalCheckoutRoot: rootRes.physicalRoot,
    lockedPhysicalCheckoutKey,
    ...(lockedPhysicalAnchor ? { lockedPhysicalAnchor } : {}),
    ...(sourceCheckoutRoot ? { sourceCheckoutRoot } : {}),
  };
}

/**
 * 事务外只读预解析工作区路径别名与 t0 物理快照：
 * - 在全部 BEGIN IMMEDIATE 写入口进入事务前执行，一次性预解析候选 workspaces 行、目标工作区与同 requestId 幂等 frozenCwd；
 * - 仅对同平台合法本机绝对路径调用 realpathSafe（支持注入 resolveReal 用于确定性单测），已卸载盘符与跨平台路径零异常；
 * - 写事务内严格仅消费本结果与已冻结 lockedPhysical*，实现事务内零 fs.* I/O。
 */
export function preResolveWorkspaceAliasesRead(
  db: SqliteDatabaseLike,
  options: PreResolveWorkspaceAliasesOptions = {},
): PreResolvedWorkspaceAliases {
  const platform = options.platform ?? process.platform;
  const resolveReal = options.resolveReal;
  const pathAliases = new Map<string, string>();
  const physicalRoots = new Map<string, string>();
  const workspaceSnapshots = new Map<string, FrozenPhysicalLockSnapshot>();
  const resolvedCache = new Map<string, { readonly physicalRoot: string; readonly foldedKey: string }>();

  const recordPath = (raw: string): { readonly physicalRoot: string; readonly foldedKey: string } => {
    const trimmed = raw.trim();
    const cached = resolvedCache.get(trimmed);
    if (cached) return cached;

    const shouldResolveReal =
      platform === process.platform && isNativeAbsoluteLocalPath(trimmed, platform);
    const resolved = shouldResolveReal ? realpathSafe(trimmed, resolveReal) : trimmed;
    const physicalRoot = normalizeWinPath(resolved);
    const foldedKey = foldPathKey(physicalRoot, platform);
    const entry = { physicalRoot, foldedKey };

    resolvedCache.set(trimmed, entry);
    pathAliases.set(trimmed, foldedKey);
    physicalRoots.set(trimmed, physicalRoot);
    const lexKey = foldPathKey(trimmed, platform);
    if (!pathAliases.has(lexKey)) {
      pathAliases.set(lexKey, foldedKey);
    }
    if (!physicalRoots.has(lexKey)) {
      physicalRoots.set(lexKey, physicalRoot);
    }
    return entry;
  };

  const explicitIds =
    !options.targetWorkspace && options.workspaceIds && options.workspaceIds.length > 0
      ? [...new Set(options.workspaceIds.map((id) => id.trim()).filter((id) => id.length > 0))]
      : null;

  const wsRows = (
    explicitIds && explicitIds.length > 0
      ? db
          .prepare(
            `SELECT id, kind, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
             FROM workspaces
             WHERE id IN (${explicitIds.map(() => '?').join(', ')})
             ORDER BY id ASC`,
          )
          .all(...explicitIds)
      : db
          .prepare(
            `SELECT id, kind, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
             FROM workspaces
             ORDER BY id ASC`,
          )
          .all()
  ) as Array<MatchedWorkspaceRow & { readonly kind: WorkspaceKind }>;

  for (const row of wsRows) {
    const lc = parseJsonObject(row.lifecycle_json);
    const anchor = readNonEmptyStr(lc['gitProbeAnchor']);
    const srcRoot = readNonEmptyStr(lc['sourceCheckoutRoot']);
    const freshSnap = buildPhysicalLockSnapshotWithRecorder(
      {
        checkoutKey: row.checkout_key,
        checkoutRoot: row.checkout_root,
        gitProbeAnchor: anchor,
        sourceCheckoutRoot: srcRoot,
      },
      recordPath,
    );
    const isHeld = row.writer_run_id !== null || row.owner_case_id !== null;
    const existingFrozen = isHeld ? extractLockedPhysicalSnapshot(lc) : null;
    workspaceSnapshots.set(
      row.id,
      existingFrozen
        ? {
            ...existingFrozen,
            ...(freshSnap.sourceCheckoutRoot ? { sourceCheckoutRoot: freshSnap.sourceCheckoutRoot } : {}),
          }
        : freshSnap,
    );
  }

  let targetSnapshot: FrozenPhysicalLockSnapshot | undefined;
  if (options.targetWorkspace) {
    targetSnapshot = buildPhysicalLockSnapshotWithRecorder(
      {
        checkoutKey: options.targetWorkspace.checkoutKey,
        checkoutRoot: options.targetWorkspace.checkoutRoot,
        gitProbeAnchor: options.targetWorkspace.gitProbeAnchor,
        sourceCheckoutRoot: readNonEmptyStr(options.targetSourceCheckoutRoot),
      },
      recordPath,
    );
  }

  let requestStoredFrozenCwd: string | undefined;
  const reqId = readNonEmptyStr(options.requestId);
  if (reqId) {
    const existingPost = db
      .prepare(`SELECT payload_json FROM posts WHERE request_id = ?`)
      .get(reqId) as { payload_json: string } | undefined;
    if (existingPost) {
      const payload = parseJsonObject(existingPost.payload_json);
      const rawStoredCwd = readNonEmptyStr(payload['frozenCwd']);
      if (rawStoredCwd) {
        requestStoredFrozenCwd = recordPath(rawStoredCwd).foldedKey;
      }
    }
  }

  if (options.extraPaths) {
    for (const p of options.extraPaths) {
      const trimmed = readNonEmptyStr(p);
      if (trimmed) recordPath(trimmed);
    }
  }

  return {
    pathAliases,
    physicalRoots,
    workspaceSnapshots,
    ...(targetSnapshot ? { targetSnapshot } : {}),
    ...(requestStoredFrozenCwd !== undefined ? { requestStoredFrozenCwd } : {}),
    platform,
  };
}

/**
 * 事务内查找已有工作区记录（零 fs.* I/O）：
 * 1. 先按 checkout_key 精确命中；
 * 2. 未命中时按同 kind 回退词法规范化比较（统一斜杠、Windows 大小写不敏感）；
 * 3. 已持锁/归属行优先比对其冻结 lockedPhysical*（即使省略 preResolved 也生效，完全释放后忽略过期快照）；
 * 4. 传入 preResolved 时对空闲或无冻结快照的历史行继续比对事务外预解析 pathAliases。
 */
export function findExistingWorkspaceRow(
  db: SqliteDatabaseLike,
  workspace: Pick<WorkspaceProbeResult, 'checkoutKey' | 'checkoutRoot'>,
  workspaceKind: WorkspaceKind,
  preResolved?: PreResolvedWorkspaceAliases,
): MatchedWorkspaceRow | undefined {
  const exact = db
    .prepare(
      `SELECT id, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces WHERE checkout_key = ?`,
    )
    .get(workspace.checkoutKey) as MatchedWorkspaceRow | undefined;
  if (exact) return exact;

  const platform = preResolved?.platform ?? process.platform;
  const targetKeyLex = foldWorkspaceKey(workspace.checkoutKey, platform);
  const targetRootLex = foldPathKey(workspace.checkoutRoot, platform);
  const targetKeyPhys = preResolved
    ? (preResolved.targetSnapshot?.lockedPhysicalCheckoutKey ??
      lookupFoldedWorkspaceKeyInTx(workspace.checkoutKey, preResolved, platform))
    : targetKeyLex;
  const targetRootPhys = preResolved
    ? (preResolved.targetSnapshot
        ? foldPathKey(preResolved.targetSnapshot.lockedPhysicalCheckoutRoot, platform)
        : lookupFoldedPathInTx(workspace.checkoutRoot, preResolved, platform))
    : targetRootLex;

  const candidates = db
    .prepare(
      `SELECT id, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces
       WHERE kind = ?
       ORDER BY updated_at DESC, id ASC`,
    )
    .all(workspaceKind) as MatchedWorkspaceRow[];

  for (const row of candidates) {
    if (foldWorkspaceKey(row.checkout_key, platform) === targetKeyLex) {
      return row;
    }
    if (workspaceKind === 'direct' && foldPathKey(row.checkout_root, platform) === targetRootLex) {
      return row;
    }

    const isHeld = row.writer_run_id !== null || row.owner_case_id !== null;
    const frozen = isHeld ? extractLockedPhysicalSnapshot(row.lifecycle_json) : null;
    if (frozen) {
      if (foldWorkspaceKey(frozen.lockedPhysicalCheckoutKey, platform) === targetKeyPhys) {
        return row;
      }
      if (
        workspaceKind === 'direct' &&
        foldPathKey(frozen.lockedPhysicalCheckoutRoot, platform) === targetRootPhys
      ) {
        return row;
      }
      continue;
    }

    if (!preResolved) continue;

    if (lookupFoldedWorkspaceKeyInTx(row.checkout_key, preResolved, platform) === targetKeyPhys) {
      return row;
    }
    if (
      workspaceKind === 'direct' &&
      lookupFoldedPathInTx(row.checkout_root, preResolved, platform) === targetRootPhys
    ) {
      return row;
    }
  }
  return undefined;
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

function pickPreferredProject(
  current: ProjectSummaryView,
  candidate: ProjectSummaryView,
): ProjectSummaryView {
  const curHash = isHashProjectId(current.projectId);
  const candHash = isHashProjectId(candidate.projectId);
  if (curHash !== candHash) {
    return candHash ? current : candidate;
  }
  const tsCmp = compareTimestampDesc(current.lastUpdatedAt, candidate.lastUpdatedAt);
  if (tsCmp !== 0) {
    return tsCmp < 0 ? current : candidate;
  }
  return current.projectId <= candidate.projectId ? current : candidate;
}

export interface MergedProjectGroup {
  readonly summary: ProjectSummaryView;
  readonly memberProjectIds: ReadonlySet<string>;
}

/**
 * 按物理规范化 projectRoot（foldFrozenCwdKey）合并历史分裂的项目汇总记录（仅用于读路径）：
 * - 优先保留非 proj- 的可读 projectId（同级取最新更新时间、再按 projectId 字典序稳定决胜）；
 * - 累加 caseCount / activeCaseCount，取最新 lastUpdatedAt；
 * - 保留组内全部原始 projectId 集合供按旧/新任意 projectId 筛选时命中合并项。
 */
export function mergeProjectGroupsByRoot(
  rows: readonly ProjectSummaryView[],
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly resolveReal?: RealpathResolver;
  },
): readonly MergedProjectGroup[] {
  const groups = new Map<
    string,
    {
      preferred: ProjectSummaryView;
      caseCount: number;
      activeCaseCount: number;
      lastUpdatedAt: string;
      memberIds: Set<string>;
    }
  >();

  for (const row of rows) {
    const trimmedRoot = typeof row.projectRoot === 'string' ? row.projectRoot.trim() : '';
    const groupKey =
      trimmedRoot.length > 0
        ? foldFrozenCwdKey(trimmedRoot, options?.platform, options?.resolveReal)
        : `id:${row.projectId}`;
    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, {
        preferred: row,
        caseCount: row.caseCount,
        activeCaseCount: row.activeCaseCount,
        lastUpdatedAt: row.lastUpdatedAt,
        memberIds: new Set([row.projectId]),
      });
      continue;
    }
    existing.preferred = pickPreferredProject(existing.preferred, row);
    existing.caseCount += row.caseCount;
    existing.activeCaseCount += row.activeCaseCount;
    if (compareTimestampDesc(row.lastUpdatedAt, existing.lastUpdatedAt) < 0) {
      existing.lastUpdatedAt = row.lastUpdatedAt;
    }
    existing.memberIds.add(row.projectId);
  }

  return [...groups.values()]
    .map((g) => ({
      summary: {
        projectId: g.preferred.projectId,
        projectRoot: g.preferred.projectRoot,
        caseCount: g.caseCount,
        activeCaseCount: g.activeCaseCount,
        lastUpdatedAt: g.lastUpdatedAt,
      },
      memberProjectIds: g.memberIds,
    }))
    .sort((a, b) => {
      const tsCmp = compareTimestampDesc(a.summary.lastUpdatedAt, b.summary.lastUpdatedAt);
      if (tsCmp !== 0) return tsCmp;
      return a.summary.projectId.localeCompare(b.summary.projectId);
    });
}
