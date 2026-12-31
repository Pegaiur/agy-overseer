// packages/store/src/writes-worker.ts — V6 Worker 创建/续问/退役单事务写路径

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  resolveEphemeralTriState,
  validateExternalCodexEphemeralInput,
  type NormalizedCaseSourceInput,
  type ResolvedCaseSourceEntry,
  type RunAccess,
  type V6SeatSpec,
  type V6WorkerConfig,
  type WorkspaceDispatchMode,
  type WorkspaceKind,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { foldFrozenCwdKey, foldPathKey, type RealpathResolver } from '@ovsr/platform';
import {
  parseJsonArray,
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import {
  checkSessionAndMemoryConflicts,
  normalizeMemoryResourceKey,
  normalizeSessionResourceKey,
} from './session-keys.ts';
import {
  acquireWorkspaceWriteLock,
  assertWriteLockAvailable,
  releaseIdleWorkspaceOwnershipForCaseInTx,
} from './workspace-locks.ts';
import {
  extractRunExpectedLockedCheckout,
  preResolveWorkspaceAliasesRead,
  resolveExpectedLockedCheckoutInTx,
  type FrozenPhysicalCheckout,
} from './workspace-lookup.ts';
import { ensureWorkspaceRow, insertRunRow } from './writes-primitives.ts';
import {
  acquireWorkerLeaseInTx,
  assertWorkerPhysicallyFreeInTx,
  buildContinueWorkerDispatchIntent,
  buildCreateWorkerDispatchIntent,
  buildWorkerCandidateCaseIds,
  buildWorkerExecutionJson,
  findExistingWorkspaceRowInTx,
  loadV6WorkerRowInTx,
  mergeWorkerTurnExecutionSnapshot,
  queryWorkerUnreleasedRunsInTx,
  releaseAllRoomWorkerLeasesInTx,
  releaseWorkerLeaseInTx,
  replayWorkerDispatchIfExists,
  resolveWorkerContinueMemoryKey,
  type AcquiredWorkerLeaseInfo,
  type SlotCallerOverrides,
  type V6WorkerRow,
  type WorkerUnreleasedScan,
} from './writes-worker-lease.ts';

export {
  acquireWorkerLeaseInTx,
  assertWorkerPhysicallyFreeInTx,
  buildWorkerCandidateCaseIds,
  buildWorkerExecutionJson,
  findExistingWorkspaceRowInTx,
  loadV6WorkerRowInTx,
  mergeWorkerTurnExecutionSnapshot,
  queryWorkerUnreleasedRunsInTx,
  releaseAllRoomWorkerLeasesInTx,
  releaseWorkerLeaseInTx,
  replayWorkerDispatchIfExists,
  resolveWorkerContinueMemoryKey,
  type AcquiredWorkerLeaseInfo,
  type SlotCallerOverrides,
  type V6WorkerRow,
  type WorkerUnreleasedScan,
};

export interface CreateWorkerDispatchInput {
  readonly requestId: string;
  readonly instanceId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly frozenCwd: string;
  readonly workspace: WorkspaceProbeResult;
  readonly workspaceMode?: WorkspaceDispatchMode;
  readonly workspaceKind?: WorkspaceKind;
  readonly baseCommit?: string | null;
  readonly workspaceLifecycleExtra?: Readonly<Record<string, unknown>>;
  readonly title: string;
  readonly brief: string;
  readonly profile: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly keep?: boolean;
  readonly workerId?: string;
  readonly runId?: string;
  readonly sessionKey?: string | null;
  readonly memoryKey?: string | null;
  readonly explicitMemoryKey?: string | null;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly ephemeral?: boolean;
  readonly codexDefaultEphemeral?: boolean;
  readonly threadId?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly resolvedSources?: readonly ResolvedCaseSourceEntry[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
  readonly callerOverrides?: SlotCallerOverrides;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
  readonly actorSubject?: string;
  readonly conversationId?: string;
  readonly resolveReal?: RealpathResolver;
  readonly now?: string;
}

export interface ContinueWorkerDispatchInput {
  readonly requestId: string;
  readonly instanceId: string;
  readonly workerId: string;
  readonly brief: string;
  readonly frozenCwd: string;
  readonly workspace: WorkspaceProbeResult;
  readonly workspaceId?: string;
  readonly workspaceKind?: WorkspaceKind;
  readonly baseCommit?: string | null;
  readonly workspaceLifecycleExtra?: Readonly<Record<string, unknown>>;
  readonly runId?: string;
  /** 省略时本轮结束后不退役；显式 false 设 turnRetireOnClean=true；显式 true 维持持久。 */
  readonly keep?: boolean;
  readonly access?: RunAccess;
  readonly purpose?: string;
  readonly sessionKey?: string | null;
  readonly memoryKey?: string | null;
  readonly explicitMemoryKey?: string | null;
  readonly memoryScope?: string | null;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly threadId?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly resolvedSources?: readonly ResolvedCaseSourceEntry[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
  readonly callerOverrides?: SlotCallerOverrides;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
  readonly resolveReal?: RealpathResolver;
  readonly now?: string;
}

export interface WorkerDispatchResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly workerId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly segment: number;
  readonly revision: number;
  readonly waitId: string;
  readonly keep: boolean;
  readonly replayed: boolean;
}

export interface RetireWorkerInput {
  readonly requestId: string;
  readonly workerId: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly now?: string;
}

export interface RetireWorkerResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly workerId: string;
  readonly caseId: string;
  readonly action: 'retire';
  readonly state: 'closed';
  readonly revision: number;
  readonly segment: number;
  readonly retiredAt: string;
  readonly replayed: boolean;
}

/** 单事务创建 V6 Worker 实例（wrk-<uuid>、template='single'、remaining_runs=0）并写入首轮 Run。 */
export function createWorkerDispatchTx(
  db: SqliteDatabaseLike,
  input: CreateWorkerDispatchInput,
): WorkerDispatchResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const instanceId = requireNonEmptyString(input.instanceId, 'instanceId');
  const projectId = requireNonEmptyString(input.projectId, 'projectId');
  const projectRoot = requireNonEmptyString(input.projectRoot, 'projectRoot');
  const foldedCwd = foldFrozenCwdKey(
    requireNonEmptyString(input.frozenCwd, 'frozenCwd'),
    process.platform,
    input.resolveReal,
  );
  const now = input.now ?? new Date().toISOString();
  const keep = input.keep === true;

  validateExternalCodexEphemeralInput({
    adapter: input.adapter,
    template: 'single',
    keep,
    ephemeral: input.ephemeral,
    threadId: input.threadId,
  });

  const workspaceMode: WorkspaceDispatchMode = input.workspaceMode ?? input.workspaceKind ?? 'direct';
  const intentStr = buildCreateWorkerDispatchIntent({
    ...input,
    keep,
    workspaceMode,
    workspaceCwdRel: input.workspace.cwdRel,
  });
  const targetSourceRoot =
    typeof input.workspaceLifecycleExtra?.['sourceCheckoutRoot'] === 'string'
      ? input.workspaceLifecycleExtra['sourceCheckoutRoot']
      : input.workspaceKind === 'worktree'
        ? projectRoot
        : undefined;
  const preResolved = preResolveWorkspaceAliasesRead(db, {
    requestId,
    targetWorkspace: input.workspace,
    targetSourceCheckoutRoot: targetSourceRoot,
    resolveReal: input.resolveReal,
  });

  return runImmediateTransaction(db, () => {
    const replayed = replayWorkerDispatchIfExists(db, requestId, intentStr, foldedCwd, preResolved);
    if (replayed) return replayed;

    const workerId = input.workerId ?? `wrk-${crypto.randomUUID()}`;
    const runId = input.runId ?? `run-${crypto.randomUUID()}`;
    const sessionKey = normalizeSessionResourceKey(input.sessionKey, input.adapter);
    const memoryKey = normalizeMemoryResourceKey(input.memoryKey);
    const pendingThreadId =
      typeof input.threadId === 'string' && input.threadId.trim().length > 0
        ? input.threadId.trim()
        : null;

    checkSessionAndMemoryConflicts(
      db,
      [{ adapter: input.adapter, memberId: 'm1', workerInstanceId: workerId, sessionKey, pendingThreadId, memoryKey }],
      { currentCaseId: workerId },
    );

    const wsRow = ensureWorkspaceRow(db, {
      workspace: input.workspace,
      workspaceKind: input.workspaceKind ?? 'direct',
      baseCommit: input.baseCommit ?? null,
      lifecycleExtra: input.workspaceLifecycleExtra,
      preResolved,
      now,
    });
    const targetSnap = preResolved.targetSnapshot;
    if (input.access === 'write') {
      assertWriteLockAvailable(
        db,
        workerId,
        {
          workspaceId: wsRow.id,
          checkoutKey: input.workspace.checkoutKey,
          checkoutRoot: input.workspace.checkoutRoot,
          gitProbeAnchor: input.workspace.gitProbeAnchor,
          ...(targetSnap
            ? {
                physicalCheckoutRoot: targetSnap.lockedPhysicalCheckoutRoot,
                physicalCheckoutKey: targetSnap.lockedPhysicalCheckoutKey,
                ...(targetSnap.lockedPhysicalAnchor
                  ? { physicalAnchor: targetSnap.lockedPhysicalAnchor }
                  : {}),
              }
            : {}),
        },
        preResolved,
      );
    }

    const ephemeralTriState = keep
      ? 'persistent'
      : resolveEphemeralTriState({ ephemeral: input.ephemeral });
    const explicitMemKey =
      typeof input.explicitMemoryKey === 'string' && input.explicitMemoryKey.trim().length > 0
        ? input.explicitMemoryKey.trim()
        : null;

    const seat: V6SeatSpec = {
      id: 'm1',
      role: 'worker',
      access: input.access,
      purpose: input.purpose,
      seatKind: 'standalone',
      workerInstanceId: workerId,
      profile: input.profile,
      workerId: input.profile,
      adapter: input.adapter,
      inlinePeer: false,
      canAskSpec: false,
      canAsk: Object.freeze([]),
      ephemeralTriState,
      ...(keep ? { ephemeral: false } : typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.thoughtLevel ? { thoughtLevel: input.thoughtLevel } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(pendingThreadId ? { threadId: pendingThreadId } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(explicitMemKey
        ? { memoryKey: explicitMemKey, explicitMemoryKey: explicitMemKey }
        : input.adapter !== 'hermes-acp' && memoryKey
          ? { memoryKey }
          : {}),
      ...(input.memoryScope !== undefined ? { memoryScope: input.memoryScope } : {}),
      ...(input.hermesHome ? { hermesHome: input.hermesHome } : {}),
    };

    const v6: V6WorkerConfig = {
      version: 6,
      kind: 'worker',
      keep,
      turnRetireOnClean: !keep,
      profile: input.profile,
      adapter: input.adapter,
      leasedCaseId: null,
      leasedMemberId: null,
      participatedCaseIds: Object.freeze([]),
      retiredAt: null,
      retireReason: null,
    };

    const effectiveExecSnap =
      input.executionSnapshot ?? (input.mode !== undefined ? { mode: input.mode } : undefined);
    const configPayload: Record<string, unknown> = {
      v6,
      caseCwd: input.workspace.cwd,
      caseCwdRel: input.workspace.cwdRel,
      workspaceMode,
      pendingWakes: [],
      ...(input.codexDefaultEphemeral === true && !keep ? { codexDefaultEphemeral: true } : {}),
      ...(typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
      ...(explicitMemKey ? { explicitMemoryKey: explicitMemKey } : {}),
      ...(pendingThreadId ? { threadId: pendingThreadId } : {}),
      ...(input.entryPaths && input.entryPaths.length > 0 ? { entryPaths: [...input.entryPaths] } : {}),
      ...(input.imagePaths && input.imagePaths.length > 0 ? { imagePaths: [...input.imagePaths] } : {}),
      ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
      ...(input.sources && input.sources.length > 0 ? { sources: [...input.sources] } : {}),
      ...(input.resolvedSources && input.resolvedSources.length > 0
        ? { resolvedSources: [...input.resolvedSources] }
        : {}),
      memberExecutionSnapshots: { m1: { ...(effectiveExecSnap ?? {}), workerInstanceId: workerId } },
    };

    db.prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief,
         actor_subject, conversation_id, config_json, members_json,
         state, reason, revision, segment, remaining_runs,
         return_holds_json, current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, 'single', ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 1, 1, 0, '{}', 0, 0, ?, ?, NULL)`,
    ).run(
      workerId,
      projectId,
      projectRoot,
      input.title,
      input.brief,
      input.actorSubject ?? null,
      input.conversationId ?? null,
      JSON.stringify(configPayload),
      JSON.stringify([seat]),
      now,
      now,
    );

    const waitId = `${workerId}.s1`;
    const receipt = {
      accepted: true as const,
      requestId,
      workerId,
      caseId: workerId,
      runId,
      segment: 1,
      revision: 1,
      waitId,
      keep,
    };
    const ctrlRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, 1, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        workerId,
        requestId,
        JSON.stringify({ action: 'dispatch', mode: 'create', keep, canonicalIntent: intentStr, frozenCwd: foldedCwd }),
        JSON.stringify(receipt),
        now,
      );

    const expectedLockedCheckout = resolveExpectedLockedCheckoutInTx({
      workspaceRow: wsRow,
      workspaceKind: input.workspaceKind ?? 'direct',
      currentCaseId: workerId,
      preResolved,
      preferTargetSnapshot: true,
    });

    insertRunRow(db, {
      id: runId,
      caseId: workerId,
      segment: 1,
      triggerPostId: Number(ctrlRes.lastInsertRowid),
      memberId: 'm1',
      workspaceId: wsRow.id,
      adapter: input.adapter,
      purpose: input.purpose,
      access: input.access,
      instanceId,
      inputJson: JSON.stringify({
        ...(input.inputPayload ?? {}),
        brief: input.brief,
        turnContext: { stage: 'single' },
        ephemeralTriState,
        ...(keep ? { ephemeral: false } : typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(pendingThreadId ? { threadId: pendingThreadId } : {}),
        expectedLockedCheckout,
      }),
      executionJson: buildWorkerExecutionJson(workerId, effectiveExecSnap),
      bindingJson: pendingThreadId ? JSON.stringify({ pendingThreadId }) : '{}',
      sessionKey,
      memoryKey,
      now,
    });

    if (input.access === 'write') {
      acquireWorkspaceWriteLock(db, {
        workspaceId: wsRow.id,
        caseId: workerId,
        runId,
        now,
        workspace: input.workspace,
        preResolved,
        lockSnapshot: targetSnap,
        skipPrecheck: true,
      });
    }
    return { ...receipt, replayed: false };
  });
}

/** 单事务按 workerId 房外续问（省略 keep 不退役；显式 keep:false 设 turnRetireOnClean=true；已租入活房拒收 BUSY/worker_leased）。 */
export function continueWorkerDispatchTx(
  db: SqliteDatabaseLike,
  input: ContinueWorkerDispatchInput,
): WorkerDispatchResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const instanceId = requireNonEmptyString(input.instanceId, 'instanceId');
  const workerId = requireNonEmptyString(input.workerId, 'workerId');
  const foldedCwd = foldFrozenCwdKey(
    requireNonEmptyString(input.frozenCwd, 'frozenCwd'),
    process.platform,
    input.resolveReal,
  );
  const now = input.now ?? new Date().toISOString();

  const intentStr = buildContinueWorkerDispatchIntent({
    ...input,
    workerId,
    workspaceCwdRel: input.workspace.cwdRel,
  });
  let targetSourceRoot =
    typeof input.workspaceLifecycleExtra?.['sourceCheckoutRoot'] === 'string'
      ? input.workspaceLifecycleExtra['sourceCheckoutRoot']
      : undefined;
  if (!targetSourceRoot && input.workspaceKind === 'worktree') {
    const caseRootRow = db
      .prepare(`SELECT project_root FROM cases WHERE id = ?`)
      .get(workerId) as { project_root: string } | undefined;
    if (caseRootRow?.project_root) {
      targetSourceRoot = caseRootRow.project_root;
    }
  }
  const preResolved = preResolveWorkspaceAliasesRead(db, {
    requestId,
    targetWorkspace: input.workspace,
    targetSourceCheckoutRoot: targetSourceRoot,
    ...(input.workspaceId ? { workspaceIds: [input.workspaceId] } : {}),
    resolveReal: input.resolveReal,
  });

  return runImmediateTransaction(db, () => {
    const replayed = replayWorkerDispatchIfExists(db, requestId, intentStr, foldedCwd, preResolved);
    if (replayed) return replayed;

    const workerRow = loadV6WorkerRowInTx(db, workerId);
    if (workerRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `Worker ${workerId} 已退役，禁止继续派发。`, {
        reason: 'worker_retired',
        details: { workerId },
      });
    }
    if (workerRow.v6.leasedCaseId !== null) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        `Worker ${workerId} 已租入协作房间 ${workerRow.v6.leasedCaseId}，禁止房外直派。`,
        {
          reason: 'worker_leased',
          details: { reason: 'worker_leased', workerId, conflictingCaseIds: [workerRow.v6.leasedCaseId] },
        },
      );
    }
    assertWorkerPhysicallyFreeInTx(db, workerId, workerRow.v6);

    const sole = parseJsonArray<Record<string, unknown>>(workerRow.members_json)[0] ?? {};
    const effectiveAccess: RunAccess = input.access ?? (sole['access'] === 'write' ? 'write' : 'read');
    const effectivePurpose =
      input.purpose ?? (typeof sole['purpose'] === 'string' && sole['purpose'] ? sole['purpose'] : 'consult');
    const effectiveAdapter = workerRow.v6.adapter;
    const runId = input.runId ?? `run-${crypto.randomUUID()}`;
    const explicitTurnSessionKey =
      input.sessionKey !== undefined
        ? normalizeSessionResourceKey(input.sessionKey, effectiveAdapter)
        : null;
    const sessionKey =
      input.sessionKey !== undefined
        ? explicitTurnSessionKey
        : normalizeSessionResourceKey(
            typeof sole['sessionKey'] === 'string' ? sole['sessionKey'] : null,
            effectiveAdapter,
          );
    const prevSnaps = workerRow.config['memberExecutionSnapshots'];
    const baseSnap =
      input.executionSnapshot ??
      (prevSnaps && typeof prevSnaps === 'object' && !Array.isArray(prevSnaps)
        ? ((prevSnaps as Record<string, unknown>)['m1'] as Readonly<Record<string, unknown>> | undefined)
        : undefined);
    const resolvedMem = resolveWorkerContinueMemoryKey({
      adapter: effectiveAdapter,
      workerId,
      profile: workerRow.v6.profile,
      runId,
      checkoutKey: input.workspace.checkoutKey,
      projectId: workerRow.project_id,
      cwd: input.workspace.cwd,
      inputMemoryKey: input.memoryKey,
      inputExplicitMemoryKey: input.explicitMemoryKey,
      inputMemoryScope: input.memoryScope,
      configExplicitMemoryKey:
        typeof workerRow.config['explicitMemoryKey'] === 'string'
          ? workerRow.config['explicitMemoryKey']
          : null,
      sole,
      baseSnap,
    });
    const memoryKey = normalizeMemoryResourceKey(resolvedMem.memoryKey);
    const pendingThreadId =
      typeof input.threadId === 'string' && input.threadId.trim().length > 0
        ? input.threadId.trim()
        : null;

    checkSessionAndMemoryConflicts(
      db,
      [{ adapter: effectiveAdapter, memberId: 'm1', workerInstanceId: workerId, sessionKey, pendingThreadId, memoryKey }],
      { currentCaseId: workerId },
    );

    const prevRuns = db
      .prepare(
        `SELECT input_json FROM runs
         WHERE case_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .all(workerId) as Array<{ input_json: string }>;
    let priorFrozen: FrozenPhysicalCheckout | null = null;
    for (const r of prevRuns) {
      const parsed = extractRunExpectedLockedCheckout(r.input_json);
      if (parsed) {
        priorFrozen = parsed;
        break;
      }
    }

    const rawExistingWsRow = input.workspaceId ? findExistingWorkspaceRowInTx(db, input.workspaceId) : null;
    const isExistingHeldBySelf =
      rawExistingWsRow !== null && rawExistingWsRow.owner_case_id === workerId;
    const rawExistingSnap = rawExistingWsRow
      ? preResolved.workspaceSnapshots.get(rawExistingWsRow.id)
      : undefined;
    const targetSnap = preResolved.targetSnapshot;
    const nonOwnedDirectDrifted =
      rawExistingWsRow !== null &&
      rawExistingWsRow.kind === 'direct' &&
      !isExistingHeldBySelf &&
      rawExistingSnap !== undefined &&
      ((targetSnap !== undefined &&
        foldPathKey(rawExistingSnap.lockedPhysicalCheckoutRoot, preResolved.platform) !==
          foldPathKey(targetSnap.lockedPhysicalCheckoutRoot, preResolved.platform)) ||
        (priorFrozen !== null &&
          foldPathKey(rawExistingSnap.lockedPhysicalCheckoutRoot, preResolved.platform) !==
            foldPathKey(priorFrozen.checkoutRoot, preResolved.platform)));
    const existingWsRow = nonOwnedDirectDrifted ? null : rawExistingWsRow;
    const wsRow =
      existingWsRow ??
      ensureWorkspaceRow(db, {
        workspace: input.workspace,
        workspaceKind: input.workspaceKind ?? 'direct',
        baseCommit: input.baseCommit ?? null,
        lifecycleExtra: input.workspaceLifecycleExtra,
        preResolved,
        now,
      });
    const effectiveSnap =
      existingWsRow && isExistingHeldBySelf ? rawExistingSnap : (targetSnap ?? rawExistingSnap);
    if (effectiveAccess === 'write') {
      assertWriteLockAvailable(
        db,
        workerId,
        {
          workspaceId: wsRow.id,
          checkoutKey: input.workspace.checkoutKey,
          checkoutRoot: input.workspace.checkoutRoot,
          gitProbeAnchor: input.workspace.gitProbeAnchor,
          ...(effectiveSnap
            ? {
                physicalCheckoutRoot: effectiveSnap.lockedPhysicalCheckoutRoot,
                physicalCheckoutKey: effectiveSnap.lockedPhysicalCheckoutKey,
                ...(effectiveSnap.lockedPhysicalAnchor
                  ? { physicalAnchor: effectiveSnap.lockedPhysicalAnchor }
                  : {}),
              }
            : {}),
        },
        preResolved,
      );
    }

    const nextKeep = input.keep === true ? true : workerRow.v6.keep;
    const upgradedToPersistent = input.keep === true;
    const nextV6: V6WorkerConfig = {
      ...workerRow.v6,
      keep: nextKeep,
      turnRetireOnClean: input.keep === false,
    };
    const nextSegment = workerRow.segment + 1;
    const nextRevision = workerRow.revision + 1;
    const turnExecSnap = mergeWorkerTurnExecutionSnapshot(baseSnap, {
      model: input.model,
      thoughtLevel: input.thoughtLevel,
      mode: input.mode,
    });
    const nextConfig: Record<string, unknown> = {
      ...workerRow.config,
      v6: nextV6,
      ...(upgradedToPersistent ? { ephemeral: false } : {}),
      ...(input.entryPaths !== undefined ? { entryPaths: [...input.entryPaths] } : {}),
      ...(input.imagePaths !== undefined ? { imagePaths: [...input.imagePaths] } : {}),
      ...(input.scope !== undefined ? { scope: [...input.scope] } : {}),
      ...(input.sources !== undefined ? { sources: [...input.sources] } : {}),
      ...(input.resolvedSources !== undefined ? { resolvedSources: [...input.resolvedSources] } : {}),
      memberExecutionSnapshots: { m1: { ...(baseSnap ?? {}), workerInstanceId: workerId } },
    };
    if (upgradedToPersistent) {
      delete nextConfig['codexDefaultEphemeral'];
    }
    const nextMembersJson = upgradedToPersistent
      ? JSON.stringify([{ ...sole, ephemeral: false, ephemeralTriState: 'persistent' }])
      : workerRow.members_json;

    db.prepare(
      `UPDATE cases
       SET state = 'running', reason = NULL, segment = ?, revision = ?, config_json = ?, members_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextSegment, nextRevision, JSON.stringify(nextConfig), nextMembersJson, now, workerId);

    const waitId = `${workerId}.s${nextSegment}`;
    const receipt = {
      accepted: true as const,
      requestId,
      workerId,
      caseId: workerId,
      runId,
      segment: nextSegment,
      revision: nextRevision,
      waitId,
      keep: nextKeep,
    };
    const ctrlRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        workerId,
        nextSegment,
        requestId,
        JSON.stringify({
          action: 'dispatch',
          mode: 'continue',
          brief: input.brief,
          ...(typeof input.keep === 'boolean' ? { keep: input.keep } : {}),
          ...(explicitTurnSessionKey ? { sessionKey: explicitTurnSessionKey } : {}),
          canonicalIntent: intentStr,
          frozenCwd: foldedCwd,
        }),
        JSON.stringify(receipt),
        now,
      );

    const expectedLockedCheckout = resolveExpectedLockedCheckoutInTx({
      workspaceRow: wsRow,
      workspaceKind: wsRow.kind ?? input.workspaceKind ?? 'direct',
      currentCaseId: workerId,
      preResolved,
      preferTargetSnapshot: !existingWsRow || !isExistingHeldBySelf,
      fallbackFrozen: priorFrozen,
    });

    insertRunRow(db, {
      id: runId,
      caseId: workerId,
      segment: nextSegment,
      triggerPostId: Number(ctrlRes.lastInsertRowid),
      memberId: 'm1',
      workspaceId: wsRow.id,
      adapter: effectiveAdapter,
      purpose: effectivePurpose,
      access: effectiveAccess,
      instanceId,
      inputJson: JSON.stringify({
        ...(input.inputPayload ?? {}),
        brief: input.brief,
        turnContext: { stage: 'single' },
        ...(nextKeep ? { ephemeral: false, ephemeralTriState: 'persistent' } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.thoughtLevel ? { thoughtLevel: input.thoughtLevel } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(explicitTurnSessionKey ? { sessionKey: explicitTurnSessionKey } : {}),
        ...(resolvedMem.memoryScope ? { memoryScope: resolvedMem.memoryScope } : {}),
        ...(pendingThreadId ? { threadId: pendingThreadId } : {}),
        expectedLockedCheckout,
      }),
      executionJson: buildWorkerExecutionJson(workerId, turnExecSnap),
      bindingJson: pendingThreadId ? JSON.stringify({ pendingThreadId }) : '{}',
      sessionKey,
      memoryKey,
      now,
    });

    if (effectiveAccess === 'write') {
      acquireWorkspaceWriteLock(db, {
        workspaceId: wsRow.id,
        caseId: workerId,
        runId,
        now,
        workspace: input.workspace,
        preResolved,
        ...(effectiveSnap ? { lockSnapshot: effectiveSnap } : {}),
        skipPrecheck: true,
      });
    }
    return { ...receipt, replayed: false };
  });
}

/** 单事务退役 V6 Worker（校验未租入活房且全仓零未释放 Run，置 state='closed'、清闲置 owner_case_id）。 */
export function retireWorkerTx(
  db: SqliteDatabaseLike,
  input: RetireWorkerInput,
): RetireWorkerResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const workerId = requireNonEmptyString(input.workerId, 'workerId');
  const now = input.now ?? new Date().toISOString();
  const reason =
    typeof input.reason === 'string' && input.reason.trim().length > 0
      ? input.reason.trim()
      : 'manual_retire';
  const intentStr = canonicalIntent({ action: 'retire', workerId, reason });

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as
      | { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string }
      | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      if (payload['action'] !== 'retire' || payload['canonicalIntent'] !== intentStr) {
        throw new ContractError(
          ERROR_CODES.REQUEST_CONFLICT,
          `request_id=${requestId} 已存在但 retire 意图不一致。`,
          { reason: 'idempotency_mismatch', details: { requestId, existingCaseId: existing.case_id } },
        );
      }
      const r = parseJsonObject(existing.receipt_json);
      const wid = String(r['workerId'] ?? existing.case_id);
      return {
        accepted: true,
        requestId,
        workerId: wid,
        caseId: wid,
        action: 'retire',
        state: 'closed',
        revision: Number(r['revision'] ?? 1),
        segment: Number(r['segment'] ?? existing.segment),
        retiredAt: String(r['retiredAt'] ?? now),
        replayed: true,
      };
    }

    const workerRow = loadV6WorkerRowInTx(db, workerId);
    if (input.expectedRevision !== undefined && workerRow.revision !== input.expectedRevision) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${workerRow.revision}。`,
        {
          reason: 'revision_mismatch',
          details: { expectedRevision: input.expectedRevision, actualRevision: workerRow.revision },
        },
      );
    }
    if (workerRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `Worker ${workerId} 已处于退役状态。`, {
        reason: 'worker_retired',
        details: { workerId },
      });
    }
    if (workerRow.v6.leasedCaseId !== null) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        `Worker ${workerId} 已租入协作房间 ${workerRow.v6.leasedCaseId}，须先移出或关闭房间再退役。`,
        {
          reason: 'worker_leased',
          details: { reason: 'worker_leased', workerId, conflictingCaseIds: [workerRow.v6.leasedCaseId] },
        },
      );
    }
    assertWorkerPhysicallyFreeInTx(db, workerId, workerRow.v6);

    const nextRevision = workerRow.revision + 1;
    const nextV6: V6WorkerConfig = {
      ...workerRow.v6,
      turnRetireOnClean: false,
      retiredAt: now,
      retireReason: reason,
    };
    db.prepare(
      `UPDATE cases
       SET state = 'closed', reason = ?, revision = ?, config_json = ?, updated_at = ?, closed_at = ?
       WHERE id = ?`,
    ).run(reason, nextRevision, JSON.stringify({ ...workerRow.config, v6: nextV6 }), now, now, workerId);

    releaseIdleWorkspaceOwnershipForCaseInTx(db, workerId, now);

    const receipt = {
      accepted: true as const,
      requestId,
      workerId,
      caseId: workerId,
      action: 'retire' as const,
      state: 'closed' as const,
      revision: nextRevision,
      segment: workerRow.segment,
      retiredAt: now,
    };
    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      workerId,
      workerRow.segment,
      requestId,
      JSON.stringify({ action: 'retire', canonicalIntent: intentStr, reason }),
      JSON.stringify(receipt),
      now,
    );

    return { ...receipt, replayed: false };
  });
}
