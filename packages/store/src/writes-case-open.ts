// packages/store/src/writes-case-open.ts — V6 协作房间单事务 open 与席位构建原语

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  MAX_CASE_RUNS,
  assertNoBorrowedPersistentInBlindBatch,
  canonicalIntent,
  compileInitialTurnSpec,
  mapV6PolicyToTemplate,
  reconstructPlanFromV6Room,
  resolveDynamicCanAskForRoster,
  serializeSourcesForCanonicalIntent,
  type CaseTemplate,
  type NormalizedCaseSourceInput,
  type PeerMode,
  type ProtocolTurnContext,
  type ResolvedCaseSourceEntry,
  type SalonEndMode,
  type V6RoomConfig,
  type V6RoomPolicy,
  type V6SeatSpec,
  type WorkspaceDispatchMode,
  type WorkspaceKind,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { foldFrozenCwdKey, type RealpathResolver } from '@ovsr/platform';
import {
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
import { acquireWorkspaceWriteLock, assertWriteLockAvailable } from './workspace-locks.ts';
import {
  preResolveWorkspaceAliasesRead,
  resolveExpectedLockedCheckoutInTx,
  resolveStoredFrozenCwdInTx,
} from './workspace-lookup.ts';
import { ensureWorkspaceRow, insertRunRow } from './writes-primitives.ts';
import {
  isExplicitEffectiveCodexEphemeralOverride,
  resolveInitialRunIsolation,
} from './writes-case-isolation.ts';
import {
  allocateDefaultSeatId,
  buildSeatInTx,
  defaultRoleForRoom,
  normalizeSeatId,
  serializeV6MemberForCanonicalIntent,
  validateRoomRosterPolicy,
  type V6RoomMemberInput,
} from './writes-case-open-helpers.ts';
import { buildWorkerExecutionJson } from './writes-worker-lease.ts';

export {
  allocateDefaultSeatId,
  buildSeatInTx,
  defaultRoleForRoom,
  normalizeSeatId,
  serializeV6MemberForCanonicalIntent,
  validateRoomRosterPolicy,
  type V6RoomMemberInput,
};

export interface OpenV6RoomInput {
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
  readonly caseId?: string;
  readonly title?: string;
  readonly brief: string;
  readonly policy?: V6RoomPolicy | null;
  readonly blind?: boolean;
  readonly end?: SalonEndMode;
  readonly maxRounds?: number | null;
  readonly maxReworks?: number;
  readonly maxRuns?: number;
  readonly peerMode?: PeerMode;
  readonly members: readonly V6RoomMemberInput[];
  readonly runIdsByMember?: Readonly<Record<string, string>>;
  readonly memoryKeysByMember?: Readonly<Record<string, string | null>>;
  readonly effectiveEphemeralByMember?: Readonly<Record<string, boolean>>;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly resolvedSources?: readonly ResolvedCaseSourceEntry[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly codexDefaultEphemeral?: boolean;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly actorSubject?: string;
  readonly conversationId?: string;
  readonly resolveReal?: RealpathResolver;
  readonly now?: string;
}

export interface OpenV6RoomResult {
  readonly accepted: true;
  readonly executed: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly policy: V6RoomPolicy | null;
  readonly revision: number;
  readonly rosterRevision: number;
  readonly segment: number;
  readonly waitId: string;
  readonly runIds: readonly string[];
  readonly solicitPostId: number | null;
  readonly replayed: boolean;
}

/** 单事务创建 V6 协作房间（单调 slotIndex、借入持久 Worker 0..1 租约、初始 rosterRevision=1 并冻结至 Run input_json）。 */
export function openV6RoomTx(
  db: SqliteDatabaseLike,
  input: OpenV6RoomInput,
): OpenV6RoomResult {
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

  const policy: V6RoomPolicy | null = input.policy ?? null;
  const template = mapV6PolicyToTemplate(policy);
  const blind =
    policy === 'verify_loop'
      ? true
      : policy === 'round_robin'
        ? input.blind !== false
        : input.blind === true;
  const maxRuns = input.maxRuns ?? (policy === null ? 8 : 12);
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_CASE_RUNS) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `maxRuns 必须为 1–${MAX_CASE_RUNS} 之间的整数。`, {
      reason: 'invalid_max_runs',
    });
  }
  const maxReworks = input.maxReworks ?? 0;
  if (!Number.isInteger(maxReworks) || maxReworks < 0 || maxReworks > 16) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'maxReworks 必须为 0–16 之间的整数。', {
      reason: 'invalid_max_reworks',
    });
  }
  const peerMode: PeerMode = input.peerMode ?? 'inline';
  const brief = requireNonEmptyString(input.brief, 'brief');
  const title =
    typeof input.title === 'string' && input.title.trim().length > 0
      ? input.title.trim()
      : brief.slice(0, 80);

  const topThreadId = typeof input.threadId === 'string' && input.threadId.trim().length > 0 ? input.threadId.trim() : undefined;
  const workspaceMode: WorkspaceDispatchMode = input.workspaceMode ?? input.workspaceKind ?? 'direct';
  const intentStr = canonicalIntent({
    action: 'open',
    policy,
    blind,
    brief,
    maxRuns,
    maxReworks,
    peerMode,
    workspaceKind: input.workspaceKind ?? 'direct',
    ...(workspaceMode !== (input.workspaceKind ?? 'direct') ? { workspaceMode } : {}),
    ...(input.workspace.cwdRel ? { workspaceCwdRel: input.workspace.cwdRel } : {}),
    ...(policy === 'round_robin' ? { end: input.end ?? 'unanimous' } : input.end !== undefined ? { end: input.end } : {}),
    ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
    ...(typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
    ...(topThreadId ? { threadId: topThreadId } : {}),
    ...(input.entryPaths && input.entryPaths.length > 0 ? { entryPaths: [...input.entryPaths] } : {}),
    ...(input.imagePaths && input.imagePaths.length > 0 ? { imagePaths: [...input.imagePaths] } : {}),
    ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
    ...(input.sources && input.sources.length > 0 ? { sources: serializeSourcesForCanonicalIntent(input.sources) } : {}),
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.sourceMode ? { sourceMode: input.sourceMode } : {}),
    members: input.members.map((m, idx) =>
      serializeV6MemberForCanonicalIntent(m, { role: defaultRoleForRoom(template, idx) }),
    ),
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
    const existing = db
      .prepare(`SELECT id, case_id, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as
      | { id: number; case_id: string; payload_json: string; receipt_json: string }
      | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      const storedCwd =
        typeof payload['frozenCwd'] === 'string' && payload['frozenCwd']
          ? resolveStoredFrozenCwdInTx(payload['frozenCwd'], preResolved)
          : '';
      if (payload['action'] === 'open' && payload['canonicalIntent'] === intentStr && storedCwd === foldedCwd) {
        const r = parseJsonObject(existing.receipt_json);
        return {
          accepted: true,
          executed: true,
          requestId,
          caseId: String(r['caseId'] ?? existing.case_id),
          template: (r['template'] as CaseTemplate) ?? template,
          policy: (r['policy'] as V6RoomPolicy | null) ?? policy,
          revision: Number(r['revision'] ?? 1),
          rosterRevision: Number(r['rosterRevision'] ?? 1),
          segment: Number(r['segment'] ?? 1),
          waitId: String(r['waitId'] ?? `${existing.case_id}.s1`),
          runIds: Array.isArray(r['runIds']) ? (r['runIds'] as string[]) : [],
          solicitPostId: typeof r['solicitPostId'] === 'number' ? r['solicitPostId'] : null,
          replayed: true,
        };
      }
      throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但 open 意图不一致。`, {
        reason: 'idempotency_mismatch',
      });
    }

    const caseId = input.caseId ?? `case-${crypto.randomUUID()}`;
    const nextInlineSlotRef = { value: 1 };
    const explicitLowerSet = new Set<string>();
    for (const raw of input.members) {
      if (raw.id !== undefined) {
        const explicitId = normalizeSeatId(raw.id, 1);
        const lower = explicitId.toLowerCase();
        if (explicitLowerSet.has(lower)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ID 重复（忽略大小写）：${explicitId}`, {
            reason: 'duplicate_member_id',
            details: { memberId: explicitId },
          });
        }
        explicitLowerSet.add(lower);
      }
    }
    const usedLowerSet = new Set<string>(explicitLowerSet);
    let autoIdCursor = 1;
    const snapshotsOut: Record<string, Readonly<Record<string, unknown>>> = {};

    const rawSeats: V6SeatSpec[] = input.members.map((raw, idx) => {
      const seatId =
        raw.id !== undefined
          ? normalizeSeatId(raw.id, 1)
          : allocateDefaultSeatId(usedLowerSet, autoIdCursor);
      if (raw.id === undefined) {
        const lower = seatId.toLowerCase();
        usedLowerSet.add(lower);
        const mNum = /^m(\d+)$/.exec(lower);
        if (mNum) autoIdCursor = Number(mNum[1]) + 1;
      }
      return buildSeatInTx(db, {
        raw,
        seatId,
        index: idx,
        template,
        peerMode,
        roomId: caseId,
        segment: 1,
        nextInlineSlotRef,
        now,
        snapshotsOut,
      });
    });

    validateRoomRosterPolicy(template, rawSeats);
    const resolvedSeats = resolveDynamicCanAskForRoster(rawSeats, template);

    const v6Room: V6RoomConfig = {
      version: 6,
      kind: 'room',
      policy,
      blind,
      nextInlineSlot: nextInlineSlotRef.value,
      rosterRevision: 1,
      removedMemberIds: Object.freeze([]),
    };

    const startMode =
      policy === 'verify_loop' ? 'sequential' : blind ? 'blind_parallel' : 'sequential';
    const configPayload: Record<string, unknown> = {
      v6: v6Room,
      protocolVersion: 1,
      maxRuns,
      maxReworks,
      startMode,
      independentReview: policy === 'verify_loop' ? true : policy === null ? blind : false,
      peerMode,
      ...(policy === 'round_robin' ? { salonEnd: input.end ?? 'unanimous' } : {}),
      ...(policy === 'round_robin' && input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
      ...(input.codexDefaultEphemeral === true ? { codexDefaultEphemeral: true } : {}),
      ...(typeof input.ephemeral === 'boolean' ? { ephemeral: input.ephemeral } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      caseCwd: input.workspace.cwd,
      caseCwdRel: input.workspace.cwdRel,
      workspaceMode,
      pendingWakes: [],
      ...(input.entryPaths && input.entryPaths.length > 0 ? { entryPaths: [...input.entryPaths] } : {}),
      ...(input.imagePaths && input.imagePaths.length > 0 ? { imagePaths: [...input.imagePaths] } : {}),
      ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
      ...(input.sources && input.sources.length > 0 ? { sources: [...input.sources] } : {}),
      ...(input.resolvedSources && input.resolvedSources.length > 0
        ? { resolvedSources: [...input.resolvedSources] }
        : {}),
      ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
      ...(input.sourceMode ? { sourceMode: input.sourceMode } : {}),
      ...(Object.keys(snapshotsOut).length > 0 ? { memberExecutionSnapshots: snapshotsOut } : {}),
    };

    const plan = reconstructPlanFromV6Room({
      template,
      brief,
      title,
      config: configPayload,
      members: resolvedSeats as unknown as readonly Readonly<Record<string, unknown>>[],
    });
    const initialSpec = compileInitialTurnSpec(plan);
    if (initialSpec.blindIsolated) {
      assertNoBorrowedPersistentInBlindBatch(plan, initialSpec.targetMembers);
    }
    if (maxRuns < initialSpec.directBudget) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `maxRuns=${maxRuns} 不足以启动初始 ${initialSpec.targetMembers.length} 个成员。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }

    const seatById = new Map(resolvedSeats.map((s) => [s.id, s]));
    const caseThreadEligibleSet = new Set(initialSpec.caseThreadEligibleMembers);
    const launchSpecs = initialSpec.targetMembers.map((id) => {
      const seat = seatById.get(id)!;
      const hasExplicitMemKey =
        input.memoryKeysByMember !== undefined &&
        Object.prototype.hasOwnProperty.call(input.memoryKeysByMember, id);
      // 凡盲审隔离批次绝不继承席位旧 memoryKey（仅接受外部按 runId 显式传入的隔离键，未提供则置 null）
      const effectiveMemKey = initialSpec.blindIsolated
        ? hasExplicitMemKey
          ? input.memoryKeysByMember![id]
          : null
        : hasExplicitMemKey
          ? input.memoryKeysByMember![id]
          : seat.memoryKey;
      const explicitEph =
        seat.seatKind === 'borrowed' || seat.ephemeralTriState === 'persistent'
          ? false
          : seat.ephemeralTriState === 'ephemeral'
            ? true
            : undefined;
      const seatTid =
        typeof seat.threadId === 'string' && seat.threadId.trim().length > 0
          ? seat.threadId.trim()
          : null;
      const isolation = resolveInitialRunIsolation({
        adapter: seat.adapter,
        template,
        stage: initialSpec.stage,
        blindIsolated: initialSpec.blindIsolated,
        isBorrowedPersistentWorker: seat.seatKind === 'borrowed',
        runEphemeral: explicitEph,
        runThreadId: seatTid,
        caseEphemeral: typeof input.ephemeral === 'boolean' ? input.ephemeral : undefined,
        caseThreadId: topThreadId,
        codexDefaultEphemeral: input.codexDefaultEphemeral === true,
        caseIndependentReview: Boolean(configPayload['independentReview']),
      });
      const explicitOverride = isExplicitEffectiveCodexEphemeralOverride({
        adapter: seat.adapter,
        isBorrowedPersistentWorker: seat.seatKind === 'borrowed',
        memberEphemeralTriState: seat.ephemeralTriState,
        overrideFlag: input.effectiveEphemeralByMember?.[id] === true,
        isolation,
      });
      const effectiveEph = isolation.forceEphemeralInput || explicitOverride;
      const initialBinding = explicitOverride
        ? { sessionMode: 'ephemeral', ephemeralReason: 'run_explicit_ephemeral' }
        : isolation.initialBinding;
      const pendingThreadId =
        !isolation.clearPendingThreadId &&
        !effectiveEph &&
        seat.adapter === 'codex-gpt'
          ? (seatTid ??
              (!isolation.codexPolicy.suppressCaseThread && caseThreadEligibleSet.has(seat.id)
                ? (topThreadId ?? null)
                : null))
          : null;
      const effectiveSessionKey =
        initialSpec.blindIsolated || isolation.clearSessionKey
          ? null
          : normalizeSessionResourceKey(seat.sessionKey, seat.adapter);
      return {
        seat,
        memberId: seat.id,
        adapter: seat.adapter,
        workerInstanceId: seat.workerInstanceId ?? null,
        runId: input.runIdsByMember?.[id] ?? `run-${crypto.randomUUID()}`,
        access: initialSpec.access,
        purpose: initialSpec.stagePurposeOverride ?? seat.purpose,
        sessionKey: effectiveSessionKey,
        memoryKey: normalizeMemoryResourceKey(effectiveMemKey),
        pendingThreadId,
        effectiveEphemeral: effectiveEph,
        initialBinding,
      };
    });

    const initialSet = new Set(initialSpec.targetMembers);
    const deferredConflictItems = resolvedSeats
      .filter(
        (s) =>
          !initialSet.has(s.id) &&
          !(template === 'review_loop' && s.role === 'reviewer') &&
          !(template === 'consult' && blind),
      )
      .map((s) => ({
        memberId: s.id,
        adapter: s.adapter,
        workerInstanceId: s.workerInstanceId ?? null,
        sessionKey: normalizeSessionResourceKey(s.sessionKey, s.adapter),
        pendingThreadId:
          s.adapter === 'codex-gpt' &&
          s.ephemeralTriState !== 'ephemeral' &&
          typeof s.threadId === 'string' &&
          s.threadId.trim().length > 0
            ? s.threadId.trim()
            : null,
        memoryKey: null,
      }));
    checkSessionAndMemoryConflicts(db, [...launchSpecs, ...deferredConflictItems], { currentCaseId: caseId });

    const wsRow = ensureWorkspaceRow(db, {
      workspace: input.workspace,
      workspaceKind: input.workspaceKind ?? 'direct',
      baseCommit: input.baseCommit ?? null,
      lifecycleExtra: input.workspaceLifecycleExtra,
      preResolved,
      now,
    });
    const targetSnap = preResolved.targetSnapshot;
    const writers = launchSpecs.filter((s) => s.access === 'write');
    if (writers.length === 1) {
      assertWriteLockAvailable(
        db,
        caseId,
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

    db.prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief,
         actor_subject, conversation_id, config_json, members_json,
         state, reason, revision, segment, remaining_runs,
         return_holds_json, current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 1, 1, ?, '{}', 0, 0, ?, ?, NULL)`,
    ).run(
      caseId,
      template,
      projectId,
      projectRoot,
      title,
      brief,
      input.actorSubject ?? null,
      input.conversationId ?? null,
      JSON.stringify(configPayload),
      JSON.stringify(resolvedSeats),
      maxRuns - launchSpecs.length,
      now,
      now,
    );

    const waitId = `${caseId}.s1`;
    const runIds = launchSpecs.map((s) => s.runId);
    const ctrlRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, 1, 'control', NULL, NULL, NULL, NULL, ?, ?, '{}', ?)`,
      )
      .run(
        caseId,
        requestId,
        JSON.stringify({ action: 'open', policy, blind, rosterRevision: 1, canonicalIntent: intentStr, frozenCwd: foldedCwd }),
        now,
      );
    const controlPostId = Number(ctrlRes.lastInsertRowid);

    let triggerPostId = controlPostId;
    let solicitPostId: number | null = null;
    if (initialSpec.needsSolicit) {
      const solRes = db
        .prepare(
          `INSERT INTO posts (
             case_id, segment, kind, from_member, to_members_json,
             ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
           ) VALUES (?, 1, 'question', NULL, ?, NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          caseId,
          JSON.stringify(initialSpec.targetMembers),
          JSON.stringify({
            kind: 'solicit',
            stage: initialSpec.stage,
            independentReview: initialSpec.blindIsolated,
            ...(initialSpec.initialRound !== undefined ? { round: initialSpec.initialRound } : {}),
          }),
          now,
        );
      solicitPostId = Number(solRes.lastInsertRowid);
      triggerPostId = solicitPostId;
      db.prepare(`UPDATE cases SET current_q = ?, updated_at = ? WHERE id = ?`).run(solicitPostId, now, caseId);
    }

    const receipt = {
      accepted: true as const,
      executed: true as const,
      requestId,
      caseId,
      template,
      policy,
      revision: 1,
      rosterRevision: 1,
      segment: 1,
      waitId,
      runIds,
      solicitPostId,
    };
    db.prepare(`UPDATE posts SET receipt_json = ? WHERE id = ?`).run(JSON.stringify(receipt), controlPostId);

    const turnContext: ProtocolTurnContext = {
      stage: initialSpec.stage,
      ...(solicitPostId ? { solicitPostId } : {}),
      ...(initialSpec.initialCycle !== undefined ? { cycle: initialSpec.initialCycle } : {}),
      ...(initialSpec.initialRound !== undefined ? { round: initialSpec.initialRound } : {}),
    };

    const expectedLockedCheckout = resolveExpectedLockedCheckoutInTx({
      workspaceRow: wsRow,
      workspaceKind: input.workspaceKind ?? 'direct',
      currentCaseId: caseId,
      preResolved,
      preferTargetSnapshot: true,
    });

    for (const spec of launchSpecs) {
      const explicitEph =
        spec.seat.seatKind === 'borrowed' || spec.seat.ephemeralTriState === 'persistent'
          ? false
          : spec.seat.ephemeralTriState === 'ephemeral'
            ? true
            : undefined;
      const resolvedRunEph =
        spec.seat.adapter === 'codex-gpt' && spec.effectiveEphemeral ? true : explicitEph;
      const runInput: Record<string, unknown> = {
        brief,
        rosterRevision: 1,
        turnContext,
        ephemeralTriState: spec.seat.ephemeralTriState,
        ...(resolvedRunEph !== undefined ? { ephemeral: resolvedRunEph } : {}),
        ...(spec.seat.mode === null ? { mode: null } : {}),
        ...(spec.seat.threadId ? { threadId: spec.seat.threadId } : {}),
        expectedLockedCheckout,
      };
      const execJson = spec.seat.workerInstanceId
        ? buildWorkerExecutionJson(spec.seat.workerInstanceId, snapshotsOut[spec.memberId])
        : snapshotsOut[spec.memberId]
          ? JSON.stringify(snapshotsOut[spec.memberId])
          : '{}';
      const initBinding: Record<string, unknown> = {
        ...spec.initialBinding,
        ...(spec.pendingThreadId ? { pendingThreadId: spec.pendingThreadId } : {}),
      };
      insertRunRow(db, {
        id: spec.runId,
        caseId,
        segment: 1,
        triggerPostId,
        memberId: spec.memberId,
        workspaceId: wsRow.id,
        adapter: spec.adapter,
        purpose: spec.purpose,
        access: spec.access,
        instanceId,
        inputJson: JSON.stringify(runInput),
        executionJson: execJson,
        bindingJson: JSON.stringify(initBinding),
        sessionKey: spec.sessionKey,
        memoryKey: spec.memoryKey,
        now,
      });
    }

    if (writers.length === 1) {
      acquireWorkspaceWriteLock(db, {
        workspaceId: wsRow.id,
        caseId,
        runId: writers[0]!.runId,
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
