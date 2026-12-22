// v4 workspaces 子域：工作区词法与元数据归一化、行创建、写锁互斥、重叠检测、新案占树与原树重挂（零静态 node:sqlite）。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import {
  computeCheckoutKey,
  computeCwdRel,
  decodeWorkspaceInputPath,
  foldPathForCompare,
  hasCheckoutOverlap,
} from '../shared/workspace.mjs';
import { assertActiveInstanceId, parseStoredJson } from './common.mjs';

/**
 * LEFT JOIN workspaces w 统一列别名片段，避免覆盖 runs.id / created_at / updated_at。
 */
export const JOINED_WORKSPACE_COLUMNS_SQL = `
  w.id AS ws_id,
  w.checkout_key AS ws_checkout_key,
  w.checkout_root AS ws_checkout_root,
  w.repo_key AS ws_repo_key,
  w.kind AS ws_kind,
  w.base_commit AS ws_base_commit,
  w.owner_case_id AS ws_owner_case_id,
  w.writer_run_id AS ws_writer_run_id,
  w.lifecycle_json AS ws_lifecycle_json,
  w.created_at AS ws_created_at,
  w.updated_at AS ws_updated_at
`.trim();

/**
 * 词法归一化工作区路径与 checkoutKey（不触碰文件系统）。
 */
export function normalizeLexicalCheckout(rawPath, { isGit = false } = {}) {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '工作目录路径不能为空。');
  }
  const decoded = decodeWorkspaceInputPath(raw);
  if (!decoded.ok) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `工作目录路径非法：${decoded.message}`);
  }
  const normPath = decoded.path;
  const key = computeCheckoutKey(normPath, { isGit });
  return {
    checkoutRoot: normPath,
    checkoutKey: key,
    foldedRoot: foldPathForCompare(normPath),
  };
}

/**
 * 统一工作区元数据归一化器。
 */
export function normalizeWorkspaceMeta(rawRoot, rawWs = null, { fallbackKind = 'direct', fallbackCwd = null } = {}) {
  const rawKey = typeof rawWs?.checkoutKey === 'string' && rawWs.checkoutKey.trim()
    ? rawWs.checkoutKey.trim()
    : null;
  const targetPath = typeof rawWs?.checkoutRoot === 'string' && rawWs.checkoutRoot.trim()
    ? rawWs.checkoutRoot.trim()
    : rawRoot;
  if (!targetPath) return null;
  const explicitGitState =
    rawWs?.gitState === 'git' || rawWs?.gitState === 'none' || rawWs?.gitState === 'unknown'
      ? rawWs.gitState
      : null;
  const isGit = explicitGitState === 'git' || Boolean(rawKey && rawKey.toLowerCase().startsWith('git:'));
  const lex = normalizeLexicalCheckout(targetPath, { isGit });
  const cwdLex = fallbackCwd ? normalizeLexicalCheckout(fallbackCwd, { isGit }) : lex;
  const checkoutKey = rawKey
    ? (/^(?:git|dir):/i.test(rawKey)
        ? rawKey.toLowerCase()
        : computeCheckoutKey(rawKey, { isGit }))
    : lex.checkoutKey;
  const kind = rawWs?.kind === 'worktree' || rawWs?.mode === 'worktree' ? 'worktree' : fallbackKind;
  const gitState = explicitGitState ?? (checkoutKey.startsWith('git:') ? 'git' : 'unknown');
  const cwdRel = typeof rawWs?.cwdRel === 'string'
    ? rawWs.cwdRel
    : (computeCwdRel(lex.checkoutRoot, cwdLex.checkoutRoot) ?? '');
  let gitProbeAnchor = null;
  const rawAnchor =
    (typeof rawWs?.gitProbeAnchor === 'string' && rawWs.gitProbeAnchor.trim()) ||
    (typeof rawWs?.lifecycle?.gitProbeAnchor === 'string' && rawWs.lifecycle.gitProbeAnchor.trim()) ||
    null;
  if (rawAnchor) {
    const anchorLex = decodeWorkspaceInputPath(rawAnchor);
    gitProbeAnchor = anchorLex.ok ? anchorLex.path : rawAnchor;
  } else if (gitState === 'unknown') {
    gitProbeAnchor = lex.checkoutRoot;
  }
  const lifecycle = isPlainObject(rawWs?.lifecycle)
    ? {
        ...rawWs.lifecycle,
        ...(rawWs.lifecycle.gitState ? {} : { gitState }),
        ...(gitProbeAnchor && !rawWs.lifecycle.gitProbeAnchor ? { gitProbeAnchor } : {}),
      }
    : {
        gitState,
        cwdRel,
        ...(gitProbeAnchor ? { gitProbeAnchor } : {}),
      };
  return {
    workspaceId: typeof rawWs?.workspaceId === 'string' && rawWs.workspaceId.trim()
      ? rawWs.workspaceId.trim()
      : null,
    cwd: cwdLex.checkoutRoot,
    checkoutKey,
    checkoutRoot: lex.checkoutRoot,
    repoKey: typeof rawWs?.repoKey === 'string' && rawWs.repoKey.trim() ? rawWs.repoKey.trim() : null,
    kind,
    cwdRel,
    baseCommit: typeof rawWs?.baseCommit === 'string' && rawWs.baseCommit.trim() ? rawWs.baseCommit.trim() : null,
    gitState,
    explicitGitState,
    ...(gitProbeAnchor ? { gitProbeAnchor } : {}),
    lifecycle,
  };
}

/**
 * 将 workspaces 行反序列化为规范对象。
 */
export function hydrateWorkspace(row) {
  if (!row) return null;
  const lifecycle = row.lifecycle_json ? parseStoredJson(row.lifecycle_json, 'workspaces.lifecycle_json') : null;
  return {
    id: row.id,
    checkoutKey: row.checkout_key,
    checkoutRoot: row.checkout_root,
    repoKey: row.repo_key ?? null,
    kind: row.kind,
    baseCommit: row.base_commit ?? null,
    ownerCaseId: row.owner_case_id ?? null,
    writerRunId: row.writer_run_id ?? null,
    lifecycle: isPlainObject(lifecycle) ? lifecycle : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 从 LEFT JOIN workspaces w 结果行反序列化工作区对象。
 */
export function hydrateJoinedWorkspace(row, prefix = 'ws_') {
  const id = row?.[`${prefix}id`];
  if (!id) return null;
  return hydrateWorkspace({
    id,
    checkout_key: row[`${prefix}checkout_key`],
    checkout_root: row[`${prefix}checkout_root`],
    repo_key: row[`${prefix}repo_key`],
    kind: row[`${prefix}kind`],
    base_commit: row[`${prefix}base_commit`],
    owner_case_id: row[`${prefix}owner_case_id`],
    writer_run_id: row[`${prefix}writer_run_id`],
    lifecycle_json: row[`${prefix}lifecycle_json`],
    created_at: row[`${prefix}created_at`],
    updated_at: row[`${prefix}updated_at`],
  });
}

function resolveWorkspaceRowGitState(row) {
  if (typeof row?.checkout_key === 'string' && row.checkout_key.startsWith('git:')) {
    return 'git';
  }
  const lifecycle = row?.lifecycle_json ? parseStoredJson(row.lifecycle_json, 'workspaces.lifecycle_json') : null;
  if (
    lifecycle?.gitState === 'git' ||
    lifecycle?.gitState === 'none' ||
    lifecycle?.gitState === 'unknown'
  ) {
    return lifecycle.gitState;
  }
  return 'unknown';
}

function buildWorkspaceOverlapCandidate(row) {
  const lifecycle = row?.lifecycle_json ? parseStoredJson(row.lifecycle_json, 'workspaces.lifecycle_json') : null;
  return {
    checkoutKey: row.checkout_key,
    checkoutRoot: row.checkout_root,
    gitState: resolveWorkspaceRowGitState(row),
    ...(typeof lifecycle?.gitProbeAnchor === 'string' && lifecycle.gitProbeAnchor.trim()
      ? { gitProbeAnchor: lifecycle.gitProbeAnchor.trim() }
      : {}),
  };
}

/**
 * 装配 workspaces 子域（与 createPostsDomain 同构，全部静态语句在初始化期预编译）。
 */
export function createCasesWorkspacesDomain(ctx) {
  const { db } = ctx;

  db.function('ovsr_fold_path', (rawRoot) => {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) return '';
    const decoded = decodeWorkspaceInputPath(rawRoot);
    return foldPathForCompare(decoded.ok ? decoded.path : rawRoot);
  });

  const stmtWorkspaceById = db.prepare('SELECT * FROM workspaces WHERE id = ?');
  const stmtWorkspaceByKey = db.prepare('SELECT * FROM workspaces WHERE checkout_key = ?');
  const stmtWorkspacesByOwner = db.prepare(
    'SELECT * FROM workspaces WHERE owner_case_id = ? ORDER BY created_at ASC, id ASC',
  );
  const stmtWorkspaceByAltKeys = db.prepare(
    'SELECT * FROM workspaces WHERE checkout_key IN (?, ?) LIMIT 1',
  );
  const stmtWorkspaceByFoldedRoot = db.prepare(
    'SELECT * FROM workspaces WHERE ovsr_fold_path(checkout_root) = ? LIMIT 1',
  );
  const stmtOccupiedWorkspaces = db.prepare(
    'SELECT * FROM workspaces WHERE id <> ? AND (writer_run_id IS NOT NULL OR (owner_case_id IS NOT NULL AND owner_case_id <> ?))',
  );
  const stmtInsertWorkspace = db.prepare(
    `INSERT INTO workspaces (
      id, checkout_key, checkout_root, repo_key, kind, base_commit,
      owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
  );
  const stmtUpdateWorkspaceMeta = db.prepare(
    `UPDATE workspaces
     SET repo_key = COALESCE(?, repo_key),
         base_commit = COALESCE(?, base_commit),
         lifecycle_json = COALESCE(?, lifecycle_json),
         updated_at = ?
     WHERE id = ?`,
  );
  const stmtClaimWorkspaceForNewCase = db.prepare(
    `UPDATE workspaces
     SET owner_case_id = ?, updated_at = ?
     WHERE id = ? AND writer_run_id IS NULL AND owner_case_id IS NULL`,
  );
  const stmtAssignWorkspaceOwner = db.prepare(
    `UPDATE workspaces
     SET owner_case_id = ?, updated_at = ?
     WHERE id = ? AND (owner_case_id IS NULL OR owner_case_id = ?)`,
  );
  const stmtAcquireWorkspaceWrite = db.prepare(
    `UPDATE workspaces
     SET owner_case_id = ?, writer_run_id = ?, updated_at = ?
     WHERE id = ?
       AND writer_run_id IS NULL
       AND (owner_case_id IS NULL OR owner_case_id = ?)`,
  );
  const stmtReleaseWorkspaceWriteByRun = db.prepare(
    `UPDATE workspaces
     SET writer_run_id = NULL, updated_at = ?
     WHERE writer_run_id = ?`,
  );
  const stmtReleaseWorkspaceWriteByRunAndWs = db.prepare(
    `UPDATE workspaces
     SET writer_run_id = NULL, updated_at = ?
     WHERE writer_run_id = ? AND id = ?`,
  );
  const stmtReleaseWorkspaceOwnerIfIdle = db.prepare(
    `UPDATE workspaces
     SET owner_case_id = NULL, updated_at = ?
     WHERE owner_case_id = ? AND writer_run_id IS NULL`,
  );
  const stmtTouchWorkspace = db.prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?');
  const stmtCaseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const stmtRunById = db.prepare('SELECT * FROM runs WHERE id = ?');
  const stmtUpdateRunWorkspace = db.prepare(
    'UPDATE runs SET workspace_id = ?, updated_at = ? WHERE id = ?',
  );

  function findExactWorkspaceRowInTx(desc) {
    const direct = stmtWorkspaceByKey.get(desc.checkoutKey);
    if (direct) return direct;
    const targetFolded = foldPathForCompare(desc.checkoutRoot);
    const altHit = stmtWorkspaceByAltKeys.get(`git:${targetFolded}`, `dir:${targetFolded}`);
    if (altHit) {
      const altDecoded = decodeWorkspaceInputPath(altHit.checkout_root);
      if (foldPathForCompare(altDecoded.ok ? altDecoded.path : altHit.checkout_root) === targetFolded) {
        return altHit;
      }
    }
    return stmtWorkspaceByFoldedRoot.get(targetFolded) ?? null;
  }

  function assertNoOverlappingWorkspaceLockInTx(targetWsRow, caseId) {
    const targetObj = buildWorkspaceOverlapCandidate(targetWsRow);
    const occupied = stmtOccupiedWorkspaces.all(targetWsRow.id, caseId);
    for (const row of occupied) {
      const rowObj = buildWorkspaceOverlapCandidate(row);
      if (hasCheckoutOverlap(targetObj, rowObj)) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `工作树 ${targetWsRow.checkout_root} 与已占用工作树 ${row.checkout_root} 存在重叠冲突（owner=${row.owner_case_id ?? 'none'}, writer=${row.writer_run_id ?? 'none'}）。`,
          {
            reason: 'workspace_busy',
            workspaceId: row.id,
            ownerCaseId: row.owner_case_id ?? null,
            conflictingRunIds: row.writer_run_id ? [row.writer_run_id] : [],
            checkoutRoot: row.checkout_root,
          },
        );
      }
    }
  }

  function ensureWorkspaceRowInTx(desc, ts, { repoKey = null, baseCommit = null, lifecycle = null } = {}) {
    let row = desc.workspaceId ? stmtWorkspaceById.get(desc.workspaceId) : null;
    if (!row) {
      row = findExactWorkspaceRowInTx(desc);
    }
    if (!row) {
      const wsId = desc.workspaceId || `ws-${ctx.idGenerator()}`;
      stmtInsertWorkspace.run(
        wsId,
        desc.checkoutKey,
        desc.checkoutRoot,
        desc.repoKey,
        desc.kind,
        desc.baseCommit,
        null,
        JSON.stringify(desc.lifecycle),
        ts,
        ts,
      );
      return stmtWorkspaceById.get(wsId);
    }
    const upgradeGitState =
      desc.explicitGitState &&
      (lifecycle !== null || (desc.explicitGitState !== 'unknown' && resolveWorkspaceRowGitState(row) === 'unknown'));
    const needLifecycleUpdate = lifecycle !== null || Boolean(upgradeGitState);
    if (repoKey !== null || baseCommit !== null || needLifecycleUpdate) {
      let nextLifecycleJson = null;
      if (needLifecycleUpdate) {
        const prevLifecycle = row.lifecycle_json ? parseStoredJson(row.lifecycle_json, 'workspaces.lifecycle_json') : null;
        const merged = {
          ...(isPlainObject(prevLifecycle) ? prevLifecycle : {}),
          ...(isPlainObject(lifecycle) ? lifecycle : {}),
          ...(upgradeGitState ? { gitState: desc.explicitGitState } : {}),
        };
        nextLifecycleJson = JSON.stringify(merged);
      }
      stmtUpdateWorkspaceMeta.run(repoKey, baseCommit, nextLifecycleJson, ts, row.id);
      return stmtWorkspaceById.get(row.id);
    }
    return row;
  }

  function claimWorkspaceForNewCaseInTx(workspaceId, caseId, ts) {
    const wsRow = stmtWorkspaceById.get(workspaceId);
    if (!wsRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `待复用的工作树不存在：${workspaceId}`);
    }
    assertNoOverlappingWorkspaceLockInTx(wsRow, caseId);
    const res = stmtClaimWorkspaceForNewCase.run(caseId, ts, wsRow.id);
    if (res.changes !== 1) {
      const cur = stmtWorkspaceById.get(wsRow.id);
      throw new ContractError(
        ERROR_CODES.BUSY,
        `工作树 ${cur?.checkout_root || workspaceId} 已被占用（owner=${cur?.owner_case_id ?? 'none'}, writer=${cur?.writer_run_id ?? 'none'}），不能被新委托复用。`,
        {
          reason: 'workspace_busy',
          workspaceId: wsRow.id,
          ownerCaseId: cur?.owner_case_id ?? null,
          conflictingRunIds: cur?.writer_run_id ? [cur.writer_run_id] : [],
          checkoutRoot: cur?.checkout_root ?? null,
        },
      );
    }
    return hydrateWorkspace(stmtWorkspaceById.get(wsRow.id));
  }

  function acquireWorkspaceWriteInTx(workspaceId, caseId, runId, ts) {
    const targetWsRow = stmtWorkspaceById.get(workspaceId);
    if (!targetWsRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `工作树不存在：${workspaceId}`);
    }
    assertNoOverlappingWorkspaceLockInTx(targetWsRow, caseId);
    const res = stmtAcquireWorkspaceWrite.run(caseId, runId, ts, workspaceId, caseId);
    if (res.changes !== 1) {
      const current = stmtWorkspaceById.get(workspaceId);
      throw new ContractError(
        ERROR_CODES.BUSY,
        `工作树 ${current?.checkout_root || workspaceId} 已被占用（owner=${current?.owner_case_id ?? 'none'}, writer=${current?.writer_run_id ?? 'none'}）。`,
        {
          reason: 'workspace_busy',
          workspaceId,
          ownerCaseId: current?.owner_case_id ?? null,
          conflictingRunIds: current?.writer_run_id ? [current.writer_run_id] : [],
          checkoutRoot: current?.checkout_root ?? null,
        },
      );
    }
  }

  function reattachWorkspaceInTx({ caseId, workspaceId = null, checkoutKey = null, checkoutRoot = null }, ts) {
    const caseRow = stmtCaseById.get(caseId);
    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${caseId}`);
    }
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `委托 ${caseId} 已关闭，不能重挂工作树。`);
    }
    let wsRow = null;
    if (workspaceId) {
      wsRow = stmtWorkspaceById.get(workspaceId);
    } else if (checkoutKey) {
      wsRow = stmtWorkspaceByKey.get(checkoutKey.toLowerCase());
    } else if (checkoutRoot) {
      const desc = normalizeWorkspaceMeta(checkoutRoot, { checkoutRoot });
      wsRow = findExactWorkspaceRowInTx(desc);
    } else {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reattachWorkspace 需要提供 workspaceId、checkoutKey 或 checkoutRoot。');
    }

    if (!wsRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, '未找到待重挂的原工作树记录。');
    }
    if (wsRow.owner_case_id !== caseId) {
      throw new ContractError(
        wsRow.owner_case_id !== null ? ERROR_CODES.BUSY : ERROR_CODES.STALE_CONTROL,
        `工作树 ${wsRow.checkout_root} 当前归属（${wsRow.owner_case_id ?? 'none'}）与目标委托（${caseId}）不匹配，禁止重挂。`,
        { workspaceId: wsRow.id, ownerCaseId: wsRow.owner_case_id ?? null },
      );
    }
    if (wsRow.writer_run_id !== null) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        `工作树 ${wsRow.checkout_root} 仍存在未释放写占位（${wsRow.writer_run_id}），禁止重挂。`,
        { workspaceId: wsRow.id, conflictingRunIds: [wsRow.writer_run_id] },
      );
    }
    stmtTouchWorkspace.run(ts, wsRow.id);
    return hydrateWorkspace(stmtWorkspaceById.get(wsRow.id));
  }

  return {
    internal: {
      getWorkspaceRowById: (id) => stmtWorkspaceById.get(id) ?? null,
      listWorkspacesByOwner: (ownerCaseId) => stmtWorkspacesByOwner.all(ownerCaseId).map(hydrateWorkspace),
      ensureWorkspaceRowInTx,
      claimWorkspaceForNewCaseInTx,
      acquireWorkspaceWriteInTx,
      releaseWorkspaceWriteByRunInTx: (runId, ts) => stmtReleaseWorkspaceWriteByRun.run(ts, runId).changes,
      releaseWorkspaceWriteByRunAndWsInTx: (runId, workspaceId, ts) =>
        stmtReleaseWorkspaceWriteByRunAndWs.run(ts, runId, workspaceId).changes,
      releaseWorkspaceOwnerIfIdleInTx: (caseId, ts) =>
        stmtReleaseWorkspaceOwnerIfIdle.run(ts, caseId).changes,
      reattachWorkspaceInTx,
    },

    methods: {
      bindWorkspace({
        workspaceId = null,
        checkoutKey = null,
        checkoutRoot,
        repoKey = null,
        kind = 'direct',
        baseCommit = null,
        ownerCaseId = null,
        writerRunId = null,
        attachRunId = null,
        instanceId = null,
        expectedCaseState = null,
        expectedSegment = null,
        lifecycle = null,
        gitState = null,
      } = {}) {
        ctx.assertOpen();
        const ts = ctx.clock();
        return ctx.withTx(() => {
          // 事务内建树绑定前强验原 Case 状态与段号（避免暂停/切段/关闭后误挂到新段或已关闭 Case）
          let targetRunRow = null;
          if (expectedCaseState !== null || expectedSegment !== null) {
            if (!ownerCaseId) {
              throw new ContractError(ERROR_CODES.INVALID_INPUT, '校验 expectedCaseState/expectedSegment 时必须提供 ownerCaseId。');
            }
            const ownerCase = stmtCaseById.get(ownerCaseId);
            if (!ownerCase) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${ownerCaseId}`);
            }
            if (expectedCaseState !== null && ownerCase.state !== expectedCaseState) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `委托 ${ownerCaseId} 当前状态为 ${ownerCase.state}（期望 ${expectedCaseState}），拒绝绑定工作树。`,
                { reason: 'state_changed_during_worktree_prepare' },
              );
            }
            if (expectedSegment !== null && ownerCase.segment !== expectedSegment) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `委托 ${ownerCaseId} 当前段号为 ${ownerCase.segment}（期望 ${expectedSegment}），拒绝绑定工作树。`,
                { reason: 'state_changed_during_worktree_prepare' },
              );
            }
          }
          if (attachRunId !== null) {
            if (!ownerCaseId) {
              throw new ContractError(ERROR_CODES.INVALID_INPUT, '绑定 attachRunId 时必须同时提供 ownerCaseId。');
            }
            assertActiveInstanceId(ctx, instanceId);
            targetRunRow = stmtRunById.get(attachRunId);
            if (
              !targetRunRow ||
              targetRunRow.case_id !== ownerCaseId ||
              (expectedSegment !== null && targetRunRow.segment !== expectedSegment) ||
              (instanceId !== null && targetRunRow.instance_id !== instanceId) ||
              (targetRunRow.status !== 'starting' && targetRunRow.status !== 'running')
            ) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `运行 ${attachRunId} 状态或段号已变化，拒绝绑定工作树。`,
                { reason: 'state_changed_during_worktree_prepare' },
              );
            }
          }

          const desc = normalizeWorkspaceMeta(checkoutRoot, {
            workspaceId,
            checkoutKey,
            checkoutRoot,
            repoKey,
            kind,
            baseCommit,
            lifecycle,
            gitState,
          }, { fallbackKind: kind === 'worktree' ? 'worktree' : 'direct' });
          const wsRow = ensureWorkspaceRowInTx(desc, ts, { repoKey, baseCommit, lifecycle });

          const effectiveWriterRunId =
            writerRunId !== null
              ? writerRunId
              : (targetRunRow && targetRunRow.access === 'write' ? targetRunRow.id : null);

          if (effectiveWriterRunId !== null) {
            if (!ownerCaseId) {
              throw new ContractError(ERROR_CODES.INVALID_INPUT, '绑定 writerRunId 时必须同时提供 ownerCaseId。');
            }
            acquireWorkspaceWriteInTx(wsRow.id, ownerCaseId, effectiveWriterRunId, ts);
          } else if (ownerCaseId !== null) {
            assertNoOverlappingWorkspaceLockInTx(wsRow, ownerCaseId);
            const res = stmtAssignWorkspaceOwner.run(ownerCaseId, ts, wsRow.id, ownerCaseId);
            if (res.changes !== 1) {
              const cur = stmtWorkspaceById.get(wsRow.id);
              throw new ContractError(
                ERROR_CODES.BUSY,
                `工作树 ${cur.checkout_root} 已归属其他委托（${cur.owner_case_id}）。`,
                { workspaceId: cur.id, ownerCaseId: cur.owner_case_id },
              );
            }
          }

          if (targetRunRow) {
            stmtUpdateRunWorkspace.run(wsRow.id, ts, targetRunRow.id);
          }

          return hydrateWorkspace(stmtWorkspaceById.get(wsRow.id));
        });
      },

      reattachWorkspace({ caseId, workspaceId = null, checkoutKey = null, checkoutRoot = null } = {}) {
        ctx.assertOpen();
        const ts = ctx.clock();
        return ctx.withTx(() => reattachWorkspaceInTx({ caseId, workspaceId, checkoutKey, checkoutRoot }, ts));
      },
    },
  };
}
