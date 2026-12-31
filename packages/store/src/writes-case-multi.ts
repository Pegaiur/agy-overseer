// packages/store/src/writes-case-multi.ts — 4 模板原子建案与独立原子 publishBroadcastAndReserve

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  MAX_CASE_RUNS,
  canonicalIntent,
  compileCasePlan,
  compileInitialTurnSpec,
  isLegacyCompatibleCanonicalIntent,
  type CaseTemplate,
  type CompiledCasePlan,
  type ProtocolTurnContext,
  type RawCasePlanInput,
  type ResolvedCaseSourceEntry,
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
import { publishBlindSolicitInTx } from './gather-broadcast.ts';
import { acquireWorkspaceWriteLock, assertWriteLockAvailable } from './workspace-locks.ts';
import {
  preResolveWorkspaceAliasesRead,
  resolveExpectedLockedCheckoutInTx,
  resolveStoredFrozenCwdInTx,
} from './workspace-lookup.ts';
import {
  checkSessionAndMemoryConflicts,
  normalizeMemoryResourceKey,
  normalizeSessionResourceKey,
} from './session-keys.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import {
  loadEffectiveDeliveryForCase,
  loadIncompleteBlindSolicit,
  loadLatestSegmentExitFact,
  resolveCurrentSolicitFlags,
} from './writes-resume-context.ts';
import {
  ensureWorkspaceRow,
  insertRunRow,
  queryUnresolvedUnknownRunIds,
} from './writes-primitives.ts';
import {
  isExplicitEffectiveCodexEphemeralOverride,
  resolveInitialRunIsolation,
} from './writes-case-isolation.ts';

export interface StartMultiCaseInput {
  readonly requestId: string;
  readonly instanceId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly frozenCwd: string;
  readonly workspace: WorkspaceProbeResult;
  readonly workspaceKind?: WorkspaceKind;
  readonly baseCommit?: string | null;
  readonly workspaceLifecycleExtra?: Readonly<Record<string, unknown>>;
  readonly planInput: RawCasePlanInput;
  readonly compiledPlan?: CompiledCasePlan;
  readonly caseId?: string;
  readonly canonicalIntentOverride?: string;
  readonly runIdsByMember?: Readonly<Record<string, string>>;
  readonly executionSnapshotsByMember?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly memoryKeysByMember?: Readonly<Record<string, string | null>>;
  readonly effectiveEphemeralByMember?: Readonly<Record<string, boolean>>;
  readonly resolvedSources?: readonly ResolvedCaseSourceEntry[];
  readonly controlIntentMeta?: Readonly<Record<string, unknown>>;
  readonly actorSubject?: string;
  readonly conversationId?: string;
  readonly resolveReal?: RealpathResolver;
  readonly now?: string;
}

export interface StartMultiCaseResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly template: CompiledCasePlan['template'];
  readonly revision: number;
  readonly segment: number;
  readonly waitId: string;
  readonly runId?: string;
  readonly runIds: readonly string[];
  readonly solicitPostId: number | null;
  readonly replayed: boolean;
}

export interface PublishBroadcastInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision?: number;
  readonly solicitPostId?: number;
  readonly now?: string;
}

export interface PublishBroadcastResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly action: 'publish';
  readonly state: 'waiting';
  readonly revision: number;
  readonly segment: number;
  readonly waitId: string;
  readonly solicitPostId: number;
  readonly broadcastPostId: number;
  readonly replyPostIds: readonly number[];
  readonly incomplete?: boolean;
  readonly missingMembers?: readonly string[];
  readonly replayed: boolean;
}

/** 4 模板原子建案：单事务写入 Case + control(start) + 初始 solicit + N Runs + 写锁与预算扣减。 */
export function startMultiMemberCaseTx(
  db: SqliteDatabaseLike,
  input: StartMultiCaseInput,
): StartMultiCaseResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const instanceId = requireNonEmptyString(input.instanceId, 'instanceId');
  const projectId = requireNonEmptyString(input.projectId, 'projectId');
  const projectRoot = requireNonEmptyString(input.projectRoot, 'projectRoot');
  const foldedCwd = foldFrozenCwdKey(
    requireNonEmptyString(input.frozenCwd, 'frozenCwd'),
    process.platform,
    input.resolveReal,
  );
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
  const now = input.now ?? new Date().toISOString();

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as { id: number; case_id: string; payload_json: string; receipt_json: string } | undefined;

    if (existing) {
      const replayPlan =
        input.compiledPlan ??
        compileCasePlan(input.planInput, { defaultProtocolVersion: 1, allowLegacyMaxRuns: true });
      const replayCanonicalIntent = input.canonicalIntentOverride ?? replayPlan.canonicalIntent;
      const payload = parseJsonObject(existing.payload_json);
      const storedIntent = typeof payload['canonicalIntent'] === 'string' ? payload['canonicalIntent'] : '';
      const storedCwd =
        typeof payload['frozenCwd'] === 'string' && payload['frozenCwd']
          ? resolveStoredFrozenCwdInTx(payload['frozenCwd'], preResolved)
          : '';
      if (
        payload['action'] === 'start' &&
        storedCwd === foldedCwd &&
        isLegacyCompatibleCanonicalIntent(storedIntent, replayCanonicalIntent)
      ) {
        const r = parseJsonObject(existing.receipt_json);
        const runIds = Array.isArray(r['runIds']) ? (r['runIds'] as string[]) : [];
        return {
          accepted: true,
          requestId,
          caseId: String(r['caseId'] ?? existing.case_id),
          template: (r['template'] as CompiledCasePlan['template']) ?? replayPlan.template,
          revision: Number(r['revision'] ?? 1),
          segment: Number(r['segment'] ?? 1),
          waitId: String(r['waitId'] ?? `${existing.case_id}.s1`),
          ...(typeof r['runId'] === 'string' ? { runId: r['runId'] } : {}),
          runIds,
          solicitPostId: typeof r['solicitPostId'] === 'number' ? r['solicitPostId'] : null,
          replayed: true,
        };
      }
      throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但启动意图不一致。`, {
        reason: 'idempotency_mismatch',
      });
    }

    const plan = input.compiledPlan ?? compileCasePlan(input.planInput, { defaultProtocolVersion: 1 });
    if (!Number.isInteger(plan.maxRuns) || plan.maxRuns < 1 || plan.maxRuns > MAX_CASE_RUNS) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `maxRuns 必须为 1–${MAX_CASE_RUNS} 之间的整数。`,
        { reason: 'invalid_max_runs' },
      );
    }
    const effectiveCanonicalIntent = input.canonicalIntentOverride ?? plan.canonicalIntent;

    // 统一消费 @ovsr/protocol 单源首轮 CompiledTurnSpec（消除阶段/目标/盲审/写权平行推导）
    const initialSpec = compileInitialTurnSpec(plan);
    const initialMemberIds = initialSpec.targetMembers;
    const initialStage = initialSpec.stage;
    const initialIndependentReview = initialSpec.blindIsolated;
    const initialRound = initialSpec.initialRound;
    const initialCycle = initialSpec.initialCycle;
    const needSolicit = initialSpec.needsSolicit;

    if (plan.maxRuns < initialSpec.directBudget) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `maxRuns=${plan.maxRuns} 不足以启动初始 ${initialMemberIds.length} 个成员。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }

    const caseId = input.caseId ?? `case-${crypto.randomUUID()}`;
    const memberById = new Map(plan.members.map((m) => [m.id, m]));
    const topEphTri =
      input.planInput.ephemeralTriState ??
      (input.planInput.ephemeral === true
        ? 'ephemeral'
        : input.planInput.ephemeral === false
          ? 'persistent'
          : 'unspecified');
    const caseEphemeral =
      topEphTri === 'ephemeral'
        ? true
        : topEphTri === 'persistent'
          ? false
          : undefined;
    const caseThreadEligibleSet = new Set(initialSpec.caseThreadEligibleMembers);
    const memberExecutionSnapshots: Record<string, Readonly<Record<string, unknown>>> = {
      ...(input.executionSnapshotsByMember ?? {}),
    };
    for (const m of plan.members) {
      if (m.mode === undefined) continue;
      const existing = memberExecutionSnapshots[m.id];
      if (!existing) {
        memberExecutionSnapshots[m.id] = { mode: m.mode };
      } else if (!Object.prototype.hasOwnProperty.call(existing, 'mode')) {
        memberExecutionSnapshots[m.id] = { ...existing, mode: m.mode };
      }
    }

    const launchSpecs = initialMemberIds.map((id) => {
      const m = memberById.get(id)!;
      const access = initialSpec.access;
      const purpose = initialSpec.stagePurposeOverride ?? m.purpose;
      const effectiveMemKey =
        input.memoryKeysByMember && Object.prototype.hasOwnProperty.call(input.memoryKeysByMember, m.id)
          ? input.memoryKeysByMember[m.id]
          : m.memoryKey;
      const memberTid =
        typeof m.threadId === 'string' && m.threadId.trim().length > 0 ? m.threadId.trim() : null;
      const caseTid =
        typeof plan.threadId === 'string' && plan.threadId.trim().length > 0 ? plan.threadId.trim() : null;
      const explicitMemberEph =
        m.ephemeralTriState === 'ephemeral'
          ? true
          : m.ephemeralTriState === 'persistent'
            ? false
            : undefined;
      const isolation = resolveInitialRunIsolation({
        adapter: m.adapter,
        template: plan.template,
        stage: initialStage,
        blindIsolated: initialSpec.blindIsolated,
        isBorrowedPersistentWorker: m.seatKind === 'borrowed',
        runEphemeral: explicitMemberEph,
        runThreadId: memberTid,
        caseEphemeral,
        caseThreadId: caseTid,
        codexDefaultEphemeral: plan.codexDefaultEphemeral === true,
        caseIndependentReview: plan.independentReview,
      });
      const explicitOverride = isExplicitEffectiveCodexEphemeralOverride({
        adapter: m.adapter,
        isBorrowedPersistentWorker: m.seatKind === 'borrowed',
        memberEphemeralTriState: m.ephemeralTriState,
        overrideFlag: input.effectiveEphemeralByMember?.[m.id] === true,
        isolation,
      });
      const effectiveEph = isolation.forceEphemeralInput || explicitOverride;
      const initialBinding = explicitOverride
        ? { sessionMode: 'ephemeral', ephemeralReason: 'run_explicit_ephemeral' }
        : isolation.initialBinding;
      const pendingThreadId =
        !isolation.clearPendingThreadId &&
        !effectiveEph &&
        m.adapter === 'codex-gpt'
          ? (memberTid ??
              (!isolation.codexPolicy.suppressCaseThread && caseThreadEligibleSet.has(m.id)
                ? caseTid
                : null))
          : null;
      const effectiveSessionKey = isolation.clearSessionKey
        ? null
        : normalizeSessionResourceKey(m.sessionKey, m.adapter);
      const explicitRunId = input.runIdsByMember?.[m.id];
      return {
        member: m,
        memberId: m.id,
        adapter: m.adapter,
        workerInstanceId: m.workerInstanceId ?? null,
        runId: typeof explicitRunId === 'string' && explicitRunId.length > 0 ? explicitRunId : `run-${crypto.randomUUID()}`,
        access,
        purpose,
        sessionKey: effectiveSessionKey,
        memoryKey: normalizeMemoryResourceKey(effectiveMemKey),
        pendingThreadId,
        effectiveEphemeral: effectiveEph,
        initialBinding,
        executionSnapshot: memberExecutionSnapshots[m.id],
      };
    });

    const initialSet = new Set(initialMemberIds);
    const deferredConflictItems = plan.members
      .filter((m) => !initialSet.has(m.id) && !(plan.template === 'review_loop' && plan.reviewers.includes(m.id)) && !(plan.template === 'consult' && plan.independentReview))
      .map((m) => ({
        memberId: m.id,
        adapter: m.adapter,
        workerInstanceId: m.workerInstanceId ?? null,
        sessionKey: normalizeSessionResourceKey(m.sessionKey, m.adapter),
        pendingThreadId:
          m.adapter === 'codex-gpt' && m.ephemeralTriState !== 'ephemeral' && typeof m.threadId === 'string' && m.threadId.trim().length > 0
            ? m.threadId.trim()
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
    if (writers.length > 1) {
      throw new ContractError(ERROR_CODES.BUSY, '同案同检出禁止并发多写。', {
        reason: 'workspace_busy',
        details: {
          reason: 'workspace_busy',
          checkoutRoot: input.workspace.checkoutRoot,
        },
      });
    }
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

    const configPayload = {
      protocolVersion: plan.protocolVersion,
      maxRuns: plan.maxRuns,
      maxReworks: plan.maxReworks,
      startMode: plan.startMode,
      independentReview: plan.independentReview,
      peerMode: plan.peerMode,
      ...(plan.salonEnd !== undefined ? { salonEnd: plan.salonEnd } : {}),
      ...(plan.maxRounds !== undefined ? { maxRounds: plan.maxRounds } : {}),
      ...(plan.codexDefaultEphemeral === true ? { codexDefaultEphemeral: true } : {}),
      ...(typeof input.planInput.ephemeral === 'boolean' ? { ephemeral: input.planInput.ephemeral } : {}),
      ...(plan.threadId ? { threadId: plan.threadId } : {}),
      caseCwd: input.workspace.cwd,
      caseCwdRel: input.workspace.cwdRel,
      workspaceMode: plan.workspaceMode,
      pendingWakes: [],
      ...(plan.entryPaths ? { entryPaths: [...plan.entryPaths] } : {}),
      ...(plan.imagePaths ? { imagePaths: [...plan.imagePaths] } : {}),
      ...(plan.scope ? { scope: [...plan.scope] } : {}),
      ...(plan.sourceRunId ? { sourceRunId: plan.sourceRunId } : {}),
      ...(plan.sourceMode ? { sourceMode: plan.sourceMode } : {}),
      ...(plan.sources && plan.sources.length > 0 ? { sources: [...plan.sources] } : {}),
      ...(input.resolvedSources && input.resolvedSources.length > 0
        ? { resolvedSources: [...input.resolvedSources] }
        : {}),
      ...(Object.keys(memberExecutionSnapshots).length > 0
        ? { memberExecutionSnapshots }
        : {}),
    };

    const remainingRuns = plan.maxRuns - launchSpecs.length;
    db.prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief,
         actor_subject, conversation_id, config_json, members_json,
         state, reason, revision, segment, remaining_runs,
         return_holds_json, current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 1, 1, ?, '{}', 0, 0, ?, ?, NULL)`,
    ).run(
      caseId,
      plan.template,
      projectId,
      projectRoot,
      plan.title,
      plan.brief,
      input.actorSubject ?? null,
      input.conversationId ?? null,
      JSON.stringify(configPayload),
      JSON.stringify(plan.members),
      remainingRuns,
      now,
      now,
    );

    const waitId = `${caseId}.s1`;
    const runIds = launchSpecs.map((s) => s.runId);

    // 写入 control(start) 帖
    const ctrlRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, 1, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        caseId,
        requestId,
        JSON.stringify({
          action: 'start',
          template: plan.template,
          ephemeralTriState: true,
          canonicalIntent: effectiveCanonicalIntent,
          frozenCwd: foldedCwd,
          intent: input.controlIntentMeta ?? {
            members: plan.members.map((m) => ({
              id: m.id,
              adapter: m.adapter,
              workerId: m.workerId,
              ...(m.sessionKey ? { sessionKey: m.sessionKey } : {}),
            })),
          },
        }),
        JSON.stringify({
          accepted: true,
          requestId,
          caseId,
          template: plan.template,
          revision: 1,
          segment: 1,
          waitId,
          ...(plan.template === 'single' ? { runId: runIds[0] } : {}),
          runIds,
          solicitPostId: null,
        }),
        now,
      );
    const controlPostId = Number(ctrlRes.lastInsertRowid);

    let triggerPostId = controlPostId;
    let solicitPostId: number | null = null;
    if (needSolicit) {
      const solRes = db
        .prepare(
          `INSERT INTO posts (
             case_id, segment, kind, from_member, to_members_json,
             ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
           ) VALUES (?, 1, 'question', NULL, ?, NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          caseId,
          JSON.stringify(initialMemberIds),
          JSON.stringify({
            kind: 'solicit',
            stage: initialStage,
            independentReview: initialIndependentReview,
            ...(initialRound !== undefined ? { round: initialRound } : {}),
          }),
          now,
        );
      solicitPostId = Number(solRes.lastInsertRowid);
      triggerPostId = solicitPostId;

      // 无论是盲审还是非盲 consult，初始征询帖均写入 current_q 供后续齐卷与恢复锚定
      db.prepare(`UPDATE cases SET current_q = ?, updated_at = ? WHERE id = ?`).run(
        solicitPostId,
        now,
        caseId,
      );

      // 回填 control(start) 的 solicitPostId 到回执
      db.prepare(`UPDATE posts SET receipt_json = ? WHERE id = ?`).run(
        JSON.stringify({
          accepted: true,
          requestId,
          caseId,
          template: plan.template,
          revision: 1,
          segment: 1,
          waitId,
          ...(plan.template === 'single' ? { runId: runIds[0] } : {}),
          runIds,
          solicitPostId,
        }),
        controlPostId,
      );
    }

    const turnContext: ProtocolTurnContext = {
      stage: initialStage,
      ...(solicitPostId ? { solicitPostId } : {}),
      ...(initialCycle !== undefined ? { cycle: initialCycle } : {}),
      ...(initialRound !== undefined ? { round: initialRound } : {}),
    };

    const expectedLockedCheckout = resolveExpectedLockedCheckoutInTx({
      workspaceRow: wsRow,
      workspaceKind: input.workspaceKind ?? 'direct',
      currentCaseId: caseId,
      preResolved,
      preferTargetSnapshot: true,
    });

    for (const spec of launchSpecs) {
      const isCodexMember = spec.member.adapter === 'codex-gpt';
      // 混合 consult 的 Case 级 ephemeral 严禁污染非 Codex（如 AGY）成员的 runInput，避免误排除其持久历史
      const effectiveEphTri = isCodexMember
        ? (spec.member.ephemeralTriState !== 'unspecified' ? spec.member.ephemeralTriState : topEphTri)
        : spec.member.ephemeralTriState;
      const resolvedEphFlag =
        isCodexMember && spec.effectiveEphemeral
          ? true
          : effectiveEphTri === 'ephemeral'
            ? true
            : effectiveEphTri === 'persistent'
              ? false
              : undefined;
      const runInputPayload: Record<string, unknown> = {
        brief: plan.brief,
        rosterRevision: 1,
        turnContext,
        ephemeralTriState: effectiveEphTri,
        ...(resolvedEphFlag !== undefined ? { ephemeral: resolvedEphFlag } : {}),
        ...(spec.member.mode === null ? { mode: null } : {}),
        ...(spec.member.threadId ? { threadId: spec.member.threadId } : {}),
        expectedLockedCheckout,
      };
      const execJson = spec.member.workerInstanceId
        ? JSON.stringify({ ...(spec.executionSnapshot ?? {}), workerInstanceId: spec.member.workerInstanceId })
        : spec.executionSnapshot
          ? JSON.stringify(spec.executionSnapshot)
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
        memberId: spec.member.id,
        workspaceId: wsRow.id,
        adapter: spec.member.adapter,
        purpose: spec.purpose,
        access: spec.access,
        instanceId,
        inputJson: JSON.stringify(runInputPayload),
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

    return {
      accepted: true,
      requestId,
      caseId,
      template: plan.template,
      revision: 1,
      segment: 1,
      waitId,
      ...(plan.template === 'single' ? { runId: runIds[0] } : {}),
      runIds,
      solicitPostId,
      replayed: false,
    };
  });
}

/** 独立整笔原子事务公开广播齐卷盲审（严禁混同结算 SAVEPOINT），转 waiting/needs_ruling/published，零新 Run。 */
export function publishBroadcastAndReserveTx(
  db: SqliteDatabaseLike,
  input: PublishBroadcastInput,
): PublishBroadcastResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();
  const intentStr = canonicalIntent({
    action: 'publish',
    caseId,
    ...(input.solicitPostId ? { solicitPostId: input.solicitPostId } : {}),
  });

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string } | undefined;
    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      if (payload['action'] !== 'publish' || payload['canonicalIntent'] !== intentStr) {
        throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但 publish 意图不一致。`);
      }
      const r = parseJsonObject(existing.receipt_json);
      return {
        accepted: true,
        requestId,
        caseId: String(r['caseId'] ?? existing.case_id),
        action: 'publish',
        state: 'waiting',
        revision: Number(r['revision'] ?? 1),
        segment: Number(r['segment'] ?? existing.segment),
        waitId: String(r['waitId'] ?? `${existing.case_id}.s${existing.segment}`),
        solicitPostId: Number(r['solicitPostId']),
        broadcastPostId: Number(r['broadcastPostId']),
        replyPostIds: Array.isArray(r['replyPostIds']) ? (r['replyPostIds'] as number[]) : [],
        ...(r['incomplete'] === true ? { incomplete: true } : {}),
        ...(Array.isArray(r['missingMembers'])
          ? { missingMembers: r['missingMembers'] as string[] }
          : {}),
        replayed: true,
      };
    }

    const caseRow = db
      .prepare(
        `SELECT id, template, reason, config_json, state, segment, revision, current_v, current_q
         FROM cases WHERE id = ?`,
      )
      .get(caseId) as
      | {
          id: string;
          template: CaseTemplate;
          reason: string | null;
          config_json: string;
          state: string;
          segment: number;
          revision: number;
          current_v: number;
          current_q: number;
        }
      | undefined;
    if (!caseRow) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    if (input.expectedRevision !== undefined && caseRow.revision !== input.expectedRevision) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, 'expectedRevision 不匹配。', {
        reason: 'revision_mismatch',
        details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision },
      });
    }
    if (caseRow.state !== 'waiting') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '仅 waiting 状态允许执行 publish。', {
        reason: 'case_not_waiting',
      });
    }
    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, caseId);
    if (unresolvedRunIds.length > 0) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        '存在未显式释放的 unknown 运行占位，禁止公开广播；请先执行 release。',
        { reason: 'unresolved_runs', details: { unresolvedRunIds } },
      );
    }

    const vis = buildBlindVisibilityContext(db, caseId, caseRow.state);
    const bb = vis.blockingBlind;
    if (bb.state === 'in_flight') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审仍在途，禁止公开。', { reason: 'blind_review_pending' });
    }
    if ((bb.state !== 'ready_to_publish' && bb.state !== 'failed_incomplete') || bb.solicitPostId === null) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前无待公开的盲审征询。', { reason: 'no_ready_blind_review' });
    }
    const targetQ = input.solicitPostId ?? bb.solicitPostId;
    if (targetQ !== bb.solicitPostId) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `目标征询 ${targetQ} 与当前可公开征询 ${bb.solicitPostId} 不一致。`, {
        reason: 'stale_blind_solicit',
      });
    }
    if (bb.state === 'failed_incomplete') {
      const config = parseJsonObject(caseRow.config_json);
      const exitFact = loadLatestSegmentExitFact(
        db,
        caseId,
        caseRow.segment,
        caseRow.reason,
        caseRow.template,
        config,
      );
      const lastDelivery = loadEffectiveDeliveryForCase(db, caseId, caseRow.current_v, vis);
      const solicitFlags = resolveCurrentSolicitFlags(db, caseId, caseRow.current_q, exitFact);
      const incompleteHint = loadIncompleteBlindSolicit(
        db,
        caseId,
        vis,
        exitFact,
        lastDelivery,
        caseRow.current_q,
        solicitFlags,
      );
      if (!incompleteHint || incompleteHint.solicitPostId !== targetQ) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前阶段无对应待公开的缺卷盲审。', {
          reason: 'no_ready_blind_review',
          details: { solicitPostId: targetQ },
        });
      }
      if (!incompleteHint.hasValidReply) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审征询尚无有效回复，无法局部公开。', {
          reason: 'blind_review_empty',
          details: { solicitPostId: targetQ },
        });
      }
    }

    const published = publishBlindSolicitInTx(db, {
      caseId,
      segment: caseRow.segment,
      revision: caseRow.revision,
      solicitPostId: targetQ,
      now,
    });

    const waitId = `${caseId}.s${caseRow.segment}`;
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      action: 'publish' as const,
      state: 'waiting' as const,
      revision: published.nextRevision,
      segment: caseRow.segment,
      waitId,
      solicitPostId: targetQ,
      broadcastPostId: published.broadcastPostId,
      replyPostIds: published.replyPostIds,
      ...(published.incomplete
        ? { incomplete: true, missingMembers: published.missingMembers }
        : {}),
      exit: published.exitFact,
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, ?, NULL, ?, ?, ?, ?)`,
    ).run(
      caseId,
      caseRow.segment,
      published.broadcastPostId,
      requestId,
      JSON.stringify({
        action: 'publish',
        canonicalIntent: intentStr,
        solicitPostId: targetQ,
        broadcastPostId: published.broadcastPostId,
        exit: published.exitFact,
      }),
      JSON.stringify(receipt),
      now,
    );

    return { ...receipt, replayed: false };
  });
}
