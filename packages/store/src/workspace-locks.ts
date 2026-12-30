// packages/store/src/workspace-locks.ts — 统一工作区写锁冲突检测（零事务内 I/O）、t0 物理身份冻结与精确原子加锁/释放

import {
  ContractError,
  ERROR_CODES,
  isActiveRunStatus,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { isWithinRootWin } from '@ovsr/platform';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import {
  LOCKED_PHYSICAL_LIFECYCLE_KEYS,
  extractLockedPhysicalSnapshot,
  foldWorkspaceKey,
  lookupFoldedPathInTx,
  lookupFoldedWorkspaceKeyInTx,
  lookupPhysicalRootInTx,
  type FrozenPhysicalLockSnapshot,
  type PreResolvedWorkspaceAliases,
} from './workspace-lookup.ts';

export interface WorkspaceWriteLockTarget {
  readonly workspaceId?: string;
  readonly checkoutKey: string;
  readonly checkoutRoot: string;
  readonly gitProbeAnchor?: string;
  /** 事务外预解析出的目标物理根（可选，事务内零 I/O 重叠判定用）。 */
  readonly physicalCheckoutRoot?: string;
  /** 事务外预解析出的目标物理检出键（可选，事务内零 I/O 重叠判定用）。 */
  readonly physicalCheckoutKey?: string;
  /** 事务外预解析出的目标物理探针锚点（可选，事务内零 I/O 重叠判定用）。 */
  readonly physicalAnchor?: string;
}

export interface AcquireWorkspaceWriteLockInput {
  readonly workspaceId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly now: string;
  readonly workspace?: Pick<
    WorkspaceProbeResult,
    'checkoutKey' | 'checkoutRoot' | 'gitProbeAnchor'
  >;
  /** 事务外预解析的工作区路径别名与 t0 快照（事务内严格零 fs.* I/O）。 */
  readonly preResolved?: PreResolvedWorkspaceAliases;
  /** 目标工作区 t0 物理快照覆盖（如 startCase/createWorkerDispatch 预解析的 targetSnapshot）。 */
  readonly lockSnapshot?: FrozenPhysicalLockSnapshot;
  /** 同一 BEGIN IMMEDIATE 事务内已完成等价 assertWriteLockAvailable 预检时跳过重复全表扫描（竞争失败仍复查）。 */
  readonly skipPrecheck?: boolean;
}

interface WorkspaceBasicRow {
  readonly id: string;
  readonly checkout_key: string;
  readonly checkout_root: string;
  readonly owner_case_id: string | null;
  readonly writer_run_id: string | null;
  readonly lifecycle_json: string;
}

interface HeldWorkspaceJoinRow {
  readonly id: string;
  readonly checkout_key: string;
  readonly checkout_root: string;
  readonly owner_case_id: string | null;
  readonly writer_run_id: string | null;
  readonly lifecycle_json: string;
  readonly run_row_id: string | null;
  readonly run_case_id: string | null;
  readonly run_status: string | null;
  readonly run_released_at: string | null;
  readonly owner_case_state: string | null;
}

function addUnique(target: string[], seen: Set<string>, value: string | null | undefined): void {
  if (typeof value !== 'string' || value.length === 0 || seen.has(value)) return;
  seen.add(value);
  target.push(value);
}

function addNonEmptySet(set: Set<string>, value: string | null | undefined): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed.length > 0) set.add(trimmed);
}

function extractGitProbeAnchor(lifecycleJson: string): string | undefined {
  const lc = parseJsonObject(lifecycleJson);
  const raw = lc['gitProbeAnchor'];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined;
}

function collectTargetKeysAndPaths(
  target: WorkspaceWriteLockTarget,
  preResolved?: PreResolvedWorkspaceAliases,
): { readonly keys: ReadonlySet<string>; readonly paths: readonly string[] } {
  const platform = preResolved?.platform ?? process.platform;
  const keys = new Set<string>();
  const pathSet = new Set<string>();

  addNonEmptySet(keys, foldWorkspaceKey(target.checkoutKey, platform));
  addNonEmptySet(keys, lookupFoldedWorkspaceKeyInTx(target.checkoutKey, preResolved, platform));
  if (target.physicalCheckoutKey) {
    addNonEmptySet(keys, foldWorkspaceKey(target.physicalCheckoutKey, platform));
  }

  addNonEmptySet(pathSet, target.checkoutRoot);
  addNonEmptySet(pathSet, lookupFoldedPathInTx(target.checkoutRoot, preResolved, platform));
  if (target.gitProbeAnchor) {
    addNonEmptySet(pathSet, target.gitProbeAnchor);
    addNonEmptySet(pathSet, lookupFoldedPathInTx(target.gitProbeAnchor, preResolved, platform));
  }
  if (target.physicalCheckoutRoot) {
    addNonEmptySet(pathSet, target.physicalCheckoutRoot);
  }
  if (target.physicalAnchor) {
    addNonEmptySet(pathSet, target.physicalAnchor);
  }

  if (target.workspaceId && preResolved) {
    const wsSnap = preResolved.workspaceSnapshots.get(target.workspaceId);
    if (wsSnap) {
      addNonEmptySet(keys, foldWorkspaceKey(wsSnap.lockedPhysicalCheckoutKey, platform));
      addNonEmptySet(pathSet, wsSnap.lockedPhysicalCheckoutRoot);
      if (wsSnap.lockedPhysicalAnchor) {
        addNonEmptySet(pathSet, wsSnap.lockedPhysicalAnchor);
      }
    }
  }

  return { keys, paths: [...pathSet] };
}

function hasWorkspaceOverlapInTx(
  target: WorkspaceWriteLockTarget,
  targetKeys: ReadonlySet<string>,
  targetPaths: readonly string[],
  heldRow: HeldWorkspaceJoinRow,
  preResolved?: PreResolvedWorkspaceAliases,
): boolean {
  if (target.workspaceId !== undefined && heldRow.id === target.workspaceId) {
    return true;
  }

  const platform = preResolved?.platform ?? process.platform;
  const heldFrozen = extractLockedPhysicalSnapshot(heldRow.lifecycle_json);
  const heldAnchor = extractGitProbeAnchor(heldRow.lifecycle_json);

  // 1. 检出键重叠：同时核验冻结 t0 快照、预解析物理别名与词法回退（零 fs.* I/O）
  const heldKeys = new Set<string>();
  addNonEmptySet(heldKeys, foldWorkspaceKey(heldRow.checkout_key, platform));
  addNonEmptySet(heldKeys, lookupFoldedWorkspaceKeyInTx(heldRow.checkout_key, preResolved, platform));
  if (heldFrozen) {
    addNonEmptySet(heldKeys, foldWorkspaceKey(heldFrozen.lockedPhysicalCheckoutKey, platform));
  }
  for (const k of heldKeys) {
    if (targetKeys.has(k)) return true;
  }

  // 2. 路径/祖先重叠：同时比对持锁行冻结 t0 物理快照、预解析物理别名与词法路径
  const heldPathSet = new Set<string>();
  addNonEmptySet(heldPathSet, heldRow.checkout_root);
  addNonEmptySet(heldPathSet, lookupFoldedPathInTx(heldRow.checkout_root, preResolved, platform));
  if (heldAnchor) {
    addNonEmptySet(heldPathSet, heldAnchor);
    addNonEmptySet(heldPathSet, lookupFoldedPathInTx(heldAnchor, preResolved, platform));
  }
  if (heldFrozen) {
    addNonEmptySet(heldPathSet, heldFrozen.lockedPhysicalCheckoutRoot);
    if (heldFrozen.lockedPhysicalAnchor) {
      addNonEmptySet(heldPathSet, heldFrozen.lockedPhysicalAnchor);
    }
  }
  const heldPaths = [...heldPathSet];

  for (const a of targetPaths) {
    for (const b of heldPaths) {
      if (isWithinRootWin(a, b) || isWithinRootWin(b, a)) {
        return true;
      }
    }
  }
  return false;
}

function buildFallbackLockSnapshotInTx(
  target: WorkspaceWriteLockTarget,
  preResolved?: PreResolvedWorkspaceAliases,
): FrozenPhysicalLockSnapshot {
  const platform = preResolved?.platform ?? process.platform;
  const root =
    target.physicalCheckoutRoot ??
    lookupPhysicalRootInTx(target.checkoutRoot, preResolved, platform);
  const key =
    target.physicalCheckoutKey ??
    lookupFoldedWorkspaceKeyInTx(target.checkoutKey, preResolved, platform);
  const anchor =
    target.physicalAnchor ??
    (target.gitProbeAnchor
      ? lookupFoldedPathInTx(target.gitProbeAnchor, preResolved, platform)
      : undefined);
  return {
    lockedPhysicalCheckoutRoot: root,
    lockedPhysicalCheckoutKey: key,
    ...(anchor ? { lockedPhysicalAnchor: anchor } : {}),
  };
}

function mergeLockedPhysicalIntoLifecycleJson(
  lifecycleJson: string,
  snapshot: FrozenPhysicalLockSnapshot,
): string {
  const nextLc = parseJsonObject(lifecycleJson);
  nextLc['lockedPhysicalCheckoutRoot'] = snapshot.lockedPhysicalCheckoutRoot;
  nextLc['lockedPhysicalCheckoutKey'] = snapshot.lockedPhysicalCheckoutKey;
  if (snapshot.lockedPhysicalAnchor) {
    nextLc['lockedPhysicalAnchor'] = snapshot.lockedPhysicalAnchor;
  } else {
    delete nextLc['lockedPhysicalAnchor'];
  }
  return JSON.stringify(nextLc);
}

function stripLockedPhysicalFromLifecycleJson(lifecycleJson: string): string | null {
  const lc = parseJsonObject(lifecycleJson);
  let changed = false;
  for (const key of LOCKED_PHYSICAL_LIFECYCLE_KEYS) {
    if (key in lc) {
      delete lc[key];
      changed = true;
    }
  }
  return changed ? JSON.stringify(lc) : null;
}

function loadWorkspaceRowOrThrowNotFound(
  db: SqliteDatabaseLike,
  workspaceId: string,
): WorkspaceBasicRow {
  const row = db
    .prepare(
      `SELECT id, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces
       WHERE id = ?`,
    )
    .get(workspaceId) as WorkspaceBasicRow | undefined;

  if (!row) {
    throw new ContractError(
      ERROR_CODES.NOT_FOUND,
      `找不到工作区记录：${workspaceId}`,
      {
        reason: 'workspace_not_found',
        details: {
          reason: 'workspace_not_found',
          workspaceId,
        },
      },
    );
  }
  return row;
}

/**
 * 统一工作区写锁冲突检测与 4 态占位性质诊断（事务内零 fs.* I/O）：
 * - 单条 LEFT JOIN runs + LEFT JOIN cases 全量扫描所有重叠工作区（ORDER BY w.id ASC），严禁提前 return；
 * - 重叠判定：同时消费持锁行冻结 t0 lockedPhysical* 快照、事务外预解析 pathAliases 与词法回退，零 realpath I/O、零 `~` 猜测；
 * - 4 态占位分类（去重保序，空数组从 details 省略）：
 *   1. 活跃写：writer_run_id !== null && isActiveRunStatus(r.status) -> conflictingRunIds + 分别收集 r.case_id 与 w.owner_case_id；
 *   2. 未释放 unknown：writer_run_id !== null && r.status === 'unknown' && r.released_at === null -> 同时入 conflictingRunIds 与 unresolvedRunIds + 收集 Case IDs；
 *   3. 遗留写锁占位：writer_run_id !== null 且不命中上述两类（已终态非 unknown / 已释放 / 缺失）-> Fail-Closed 仍报 BUSY，入 conflictingRunIds 与可查 Case IDs，绝不入 unresolvedRunIds；
 *   4. 等待归属：writer_run_id === null && owner_case_id !== null && owner_case_id !== caseId -> 仅入 conflictingCaseIds（省略 conflictingRunIds）。
 * - details.next：含活跃写为 'wait'；纯未释放 unknown 为 'release'；其余（纯等待归属/遗留写锁或混合非活跃占位）为 'query_status'；严禁跨案派生 close/stop 进 suggestedActions。
 */
export function assertWriteLockAvailable(
  db: SqliteDatabaseLike,
  caseId: string,
  target: WorkspaceWriteLockTarget,
  preResolved?: PreResolvedWorkspaceAliases,
): void {
  const heldRows = db
    .prepare(
      `SELECT
         w.id,
         w.checkout_key,
         w.checkout_root,
         w.owner_case_id,
         w.writer_run_id,
         w.lifecycle_json,
         r.id AS run_row_id,
         r.case_id AS run_case_id,
         r.status AS run_status,
         r.released_at AS run_released_at,
         c.state AS owner_case_state
       FROM workspaces w
       LEFT JOIN runs r ON r.id = w.writer_run_id
       LEFT JOIN cases c ON c.id = w.owner_case_id
       WHERE w.writer_run_id IS NOT NULL
          OR (w.owner_case_id IS NOT NULL AND w.owner_case_id != ?)
       ORDER BY w.id ASC`,
    )
    .all(caseId) as HeldWorkspaceJoinRow[];

  const { keys: targetKeys, paths: targetPaths } = collectTargetKeysAndPaths(target, preResolved);

  const conflictingRunIds: string[] = [];
  const seenRunIds = new Set<string>();
  const conflictingCaseIds: string[] = [];
  const seenCaseIds = new Set<string>();
  const unresolvedRunIds: string[] = [];
  const seenUnresolvedRunIds = new Set<string>();

  let hasConflict = false;
  let hasActiveWriter = false;
  let hasUnresolvedUnknown = false;
  let hasLegacyWriterLock = false;
  let hasOwnerHold = false;
  const reasons: string[] = [];

  for (const held of heldRows) {
    if (!hasWorkspaceOverlapInTx(target, targetKeys, targetPaths, held, preResolved)) {
      continue;
    }

    hasConflict = true;

    if (held.writer_run_id !== null) {
      addUnique(conflictingRunIds, seenRunIds, held.writer_run_id);
      // 严禁使用 if/else if 或 COALESCE：分别收集 r.case_id 与 w.owner_case_id，避免跨案归属丢失
      addUnique(conflictingCaseIds, seenCaseIds, held.run_case_id);
      addUnique(conflictingCaseIds, seenCaseIds, held.owner_case_id);

      if (held.run_row_id !== null && held.run_status !== null && isActiveRunStatus(held.run_status)) {
        hasActiveWriter = true;
        reasons.push(`活跃写（run=${held.writer_run_id}，状态：${held.run_status}）`);
      } else if (
        held.run_row_id !== null &&
        held.run_status === 'unknown' &&
        held.run_released_at === null
      ) {
        hasUnresolvedUnknown = true;
        addUnique(unresolvedRunIds, seenUnresolvedRunIds, held.writer_run_id);
        reasons.push(`未释放 unknown 占位（run=${held.writer_run_id}，需显式 release 解除写锁占位）`);
      } else {
        hasLegacyWriterLock = true;
        const statusLabel = held.run_row_id === null || !held.run_status ? 'missing' : held.run_status;
        reasons.push(`遗留写锁占位（run 状态：${statusLabel}）`);
      }
      continue;
    }

    if (held.owner_case_id !== null && held.owner_case_id !== caseId) {
      hasOwnerHold = true;
      addUnique(conflictingCaseIds, seenCaseIds, held.owner_case_id);
      const caseStateLabel = held.owner_case_state ?? 'unknown';
      reasons.push(`等待归属（Case 状态：${caseStateLabel}）`);
    }
  }

  if (!hasConflict) return;

  const next: 'wait' | 'release' | 'query_status' = hasActiveWriter
    ? 'wait'
    : hasUnresolvedUnknown && !hasLegacyWriterLock && !hasOwnerHold
      ? 'release'
      : 'query_status';

  const details: Record<string, unknown> = {
    reason: 'workspace_busy',
    next,
    checkoutRoot: target.checkoutRoot,
    ...(conflictingRunIds.length > 0 ? { conflictingRunIds } : {}),
    ...(conflictingCaseIds.length > 0 ? { conflictingCaseIds } : {}),
    ...(unresolvedRunIds.length > 0 ? { unresolvedRunIds } : {}),
  };

  throw new ContractError(
    ERROR_CODES.BUSY,
    `工作区写锁冲突（${target.checkoutRoot}）：${reasons.join('；')}；严禁静默建树。`,
    {
      reason: 'workspace_busy',
      details,
    },
  );
}

/**
 * 统一工作区写锁预检、零 DDL 冻结 t0 物理身份与精确原子加锁：
 * 1. 先按 workspaceId 查行，缺失即报 ContractError(NOT_FOUND)（严禁误报 BUSY）；
 * 2. 调用 assertWriteLockAvailable 完成全表零 I/O 重叠预检；
 * 3. 在空闲工作区加锁（writer_run_id IS NULL AND owner_case_id IS NULL）或历史持归属行缺快照时，
 *    将 t0 物理快照写入 lifecycle_json.lockedPhysical*；在已持归属有效期内严禁覆写既有 lockedPhysical*；
 * 4. 若 changes !== 1，先复核行是否存在（缺失报 NOT_FOUND），行存在则复用 assertWriteLockAvailable 基于最新行态抛出完整 BUSY/workspace_busy。
 */
export function acquireWorkspaceWriteLock(
  db: SqliteDatabaseLike,
  input: AcquireWorkspaceWriteLockInput,
): void {
  const row = loadWorkspaceRowOrThrowNotFound(db, input.workspaceId);
  const rowAnchor = extractGitProbeAnchor(row.lifecycle_json);
  const existingFrozen = extractLockedPhysicalSnapshot(row.lifecycle_json);
  const isRowIdle = row.writer_run_id === null && row.owner_case_id === null;
  const candidateSnapshot =
    input.lockSnapshot ?? input.preResolved?.workspaceSnapshots.get(row.id);

  const effectiveSnapshot =
    !isRowIdle && existingFrozen !== null
      ? existingFrozen
      : (candidateSnapshot ??
        buildFallbackLockSnapshotInTx(
          {
            workspaceId: row.id,
            checkoutKey: input.workspace?.checkoutKey ?? row.checkout_key,
            checkoutRoot: input.workspace?.checkoutRoot ?? row.checkout_root,
            gitProbeAnchor: input.workspace?.gitProbeAnchor ?? rowAnchor,
          },
          input.preResolved,
        ));

  const target: WorkspaceWriteLockTarget = {
    workspaceId: row.id,
    checkoutKey: input.workspace?.checkoutKey ?? row.checkout_key,
    checkoutRoot: input.workspace?.checkoutRoot ?? row.checkout_root,
    gitProbeAnchor: input.workspace?.gitProbeAnchor ?? rowAnchor,
    physicalCheckoutRoot: effectiveSnapshot.lockedPhysicalCheckoutRoot,
    physicalCheckoutKey: effectiveSnapshot.lockedPhysicalCheckoutKey,
    ...(effectiveSnapshot.lockedPhysicalAnchor
      ? { physicalAnchor: effectiveSnapshot.lockedPhysicalAnchor }
      : {}),
  };

  if (!input.skipPrecheck) {
    assertWriteLockAvailable(db, input.caseId, target, input.preResolved);
  }

  // 在 writer_run_id IS NOT NULL 或 owner_case_id IS NOT NULL 有效期内严禁覆写既有 lockedPhysical*
  const shouldPersistSnapshot = isRowIdle || existingFrozen === null;
  const nextLifecycleJson = shouldPersistSnapshot
    ? mergeLockedPhysicalIntoLifecycleJson(row.lifecycle_json, effectiveSnapshot)
    : row.lifecycle_json;

  const lockRes = db
    .prepare(
      `UPDATE workspaces
       SET writer_run_id = ?, owner_case_id = ?, lifecycle_json = ?, updated_at = ?
       WHERE id = ? AND writer_run_id IS NULL AND (owner_case_id IS NULL OR owner_case_id = ?)`,
    )
    .run(input.runId, input.caseId, nextLifecycleJson, input.now, input.workspaceId, input.caseId);

  if (Number(lockRes.changes) === 1) {
    return;
  }

  // 竞争失败后先复核工作区行存在性，缺失报 NOT_FOUND，存在则按最新行态输出完整 4 态诊断
  const latestRow = loadWorkspaceRowOrThrowNotFound(db, input.workspaceId);
  const latestAnchor = extractGitProbeAnchor(latestRow.lifecycle_json);
  const latestTarget: WorkspaceWriteLockTarget = {
    workspaceId: latestRow.id,
    checkoutKey: input.workspace?.checkoutKey ?? latestRow.checkout_key,
    checkoutRoot: input.workspace?.checkoutRoot ?? latestRow.checkout_root,
    gitProbeAnchor: input.workspace?.gitProbeAnchor ?? latestAnchor,
    physicalCheckoutRoot: effectiveSnapshot.lockedPhysicalCheckoutRoot,
    physicalCheckoutKey: effectiveSnapshot.lockedPhysicalCheckoutKey,
    ...(effectiveSnapshot.lockedPhysicalAnchor
      ? { physicalAnchor: effectiveSnapshot.lockedPhysicalAnchor }
      : {}),
  };

  assertWriteLockAvailable(db, input.caseId, latestTarget, input.preResolved);

  throw new ContractError(
    ERROR_CODES.BUSY,
    `工作区写锁竞争失败（${latestTarget.checkoutRoot}）；严禁静默建树。`,
    {
      reason: 'workspace_busy',
      details: {
        reason: 'workspace_busy',
        next: 'query_status',
        checkoutRoot: latestTarget.checkoutRoot,
      },
    },
  );
}

/** 当工作区写锁（writer_run_id）与归属（owner_case_id）均已清空时，清理冻结的 t0 lockedPhysical* 快照。 */
export function clearLockedPhysicalSnapshotIfUnheldInTx(
  db: SqliteDatabaseLike,
  workspaceId: string,
  now: string,
): void {
  const row = db
    .prepare(
      `SELECT id, writer_run_id, owner_case_id, lifecycle_json
       FROM workspaces WHERE id = ?`,
    )
    .get(workspaceId) as
    | {
        id: string;
        writer_run_id: string | null;
        owner_case_id: string | null;
        lifecycle_json: string;
      }
    | undefined;
  if (!row || row.writer_run_id !== null || row.owner_case_id !== null) return;
  const cleaned = stripLockedPhysicalFromLifecycleJson(row.lifecycle_json);
  if (cleaned === null) return;
  db.prepare(`UPDATE workspaces SET lifecycle_json = ?, updated_at = ? WHERE id = ?`).run(
    cleaned,
    now,
    row.id,
  );
}

/** 原子释放指定 Case 名下已无写锁的工作区归属（owner_case_id = NULL），并同步清理完全释放后的 lockedPhysical* 快照。 */
export function releaseIdleWorkspaceOwnershipForCaseInTx(
  db: SqliteDatabaseLike,
  caseId: string,
  now: string,
): void {
  const rows = db
    .prepare(
      `SELECT id, lifecycle_json FROM workspaces
       WHERE owner_case_id = ? AND writer_run_id IS NULL`,
    )
    .all(caseId) as Array<{ id: string; lifecycle_json: string }>;

  for (const row of rows) {
    const cleaned = stripLockedPhysicalFromLifecycleJson(row.lifecycle_json);
    if (cleaned !== null) {
      db.prepare(
        `UPDATE workspaces
         SET owner_case_id = NULL, lifecycle_json = ?, updated_at = ?
         WHERE id = ? AND owner_case_id = ? AND writer_run_id IS NULL`,
      ).run(cleaned, now, row.id, caseId);
    } else {
      db.prepare(
        `UPDATE workspaces
         SET owner_case_id = NULL, updated_at = ?
         WHERE id = ? AND owner_case_id = ? AND writer_run_id IS NULL`,
      ).run(now, row.id, caseId);
    }
  }
}
