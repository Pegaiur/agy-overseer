// packages/store/src/writes-case-multi.ts — 4 模板原子建案与独立原子 publishBroadcastAndReserve

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  canonicalIntent,
  compileCasePlan,
  isLegacyCompatibleCanonicalIntent,
  type CompiledCasePlan,
  type ProtocolTurnContext,
  type RawCasePlanInput,
  type WorkspaceKind,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { foldPathKey, isWithinRootWin } from '@ovsr/platform';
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
import { buildBlindVisibilityContext } from './visibility.ts';
import { queryUnresolvedUnknownRunIds } from './writes-settle.ts';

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
  readonly controlIntentMeta?: Readonly<Record<string, unknown>>;
  readonly actorSubject?: string;
  readonly conversationId?: string;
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
  readonly replayed: boolean;
}

interface WorkspaceLockRow {
  readonly id: string;
  readonly checkout_key: string;
  readonly checkout_root: string;
  readonly owner_case_id: string | null;
  readonly writer_run_id: string | null;
  readonly lifecycle_json: string;
}

function ensureWorkspaceForMulti(
  db: SqliteDatabaseLike,
  workspace: WorkspaceProbeResult,
  workspaceKind: WorkspaceKind,
  baseCommit: string | null,
  lifecycleExtra: Readonly<Record<string, unknown>> | undefined,
  now: string,
): WorkspaceLockRow {
  const existing = db
    .prepare(
      `SELECT id, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces WHERE checkout_key = ?`,
    )
    .get(workspace.checkoutKey) as WorkspaceLockRow | undefined;
  if (existing) {
    // 严禁在 direct 共享工作区覆写 lifecycle_json（避免并发 Case 互相篡改 cwdRel / worktreeCwd）
    if (workspaceKind === 'worktree' && lifecycleExtra && Object.keys(lifecycleExtra).length > 0) {
      const merged = { ...parseJsonObject(existing.lifecycle_json), ...lifecycleExtra };
      const mergedJson = JSON.stringify(merged);
      db.prepare(`UPDATE workspaces SET lifecycle_json = ?, updated_at = ? WHERE id = ?`).run(
        mergedJson,
        now,
        existing.id,
      );
      return { ...existing, lifecycle_json: mergedJson };
    }
    return existing;
  }

  const wsId = `ws-${crypto.randomUUID()}`;
  const lifecycle = {
    gitState: workspace.gitState,
    ...(workspace.gitProbeAnchor ? { gitProbeAnchor: workspace.gitProbeAnchor } : {}),
    ...(lifecycleExtra ?? {}),
  };
  db.prepare(
    `INSERT INTO workspaces (
       id, checkout_key, checkout_root, repo_key, kind, base_commit,
       owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
  ).run(
    wsId,
    workspace.checkoutKey,
    workspace.checkoutRoot,
    workspace.repoKey,
    workspaceKind,
    baseCommit,
    JSON.stringify(lifecycle),
    now,
    now,
  );
  return {
    id: wsId,
    checkout_key: workspace.checkoutKey,
    checkout_root: workspace.checkoutRoot,
    owner_case_id: null,
    writer_run_id: null,
    lifecycle_json: JSON.stringify(lifecycle),
  };
}

export function assertWriteLockAvailable(
  db: SqliteDatabaseLike,
  caseId: string,
  workspace: WorkspaceProbeResult,
): void {
  const heldRows = db
    .prepare(
      `SELECT id, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces
       WHERE writer_run_id IS NOT NULL OR (owner_case_id IS NOT NULL AND owner_case_id != ?)`,
    )
    .all(caseId) as WorkspaceLockRow[];

  for (const held of heldRows) {
    const heldLifecycle = parseJsonObject(held.lifecycle_json);
    const heldAnchor = typeof heldLifecycle['gitProbeAnchor'] === 'string' ? heldLifecycle['gitProbeAnchor'] : undefined;
    const candPaths = [workspace.checkoutRoot, ...(workspace.gitProbeAnchor ? [workspace.gitProbeAnchor] : [])];
    const heldPaths = [held.checkout_root, ...(heldAnchor ? [heldAnchor] : [])];
    const sameKey = held.checkout_key === workspace.checkoutKey;
    const overlap =
      sameKey ||
      candPaths.some((a) => heldPaths.some((b) => isWithinRootWin(a, b) || isWithinRootWin(b, a)));
    if (overlap) {
      throw new ContractError(ERROR_CODES.BUSY, `工作区写锁冲突（${workspace.checkoutRoot}）。`, {
        reason: 'workspace_busy',
        details: {
          reason: 'workspace_busy',
          checkoutRoot: workspace.checkoutRoot,
          ...(held.writer_run_id ? { conflictingRunIds: [held.writer_run_id] } : {}),
        },
      });
    }
  }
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
  const foldedCwd = foldPathKey(requireNonEmptyString(input.frozenCwd, 'frozenCwd'));
  const now = input.now ?? new Date().toISOString();
  const plan = input.compiledPlan ?? compileCasePlan(input.planInput, { defaultProtocolVersion: 1 });
  const effectiveCanonicalIntent = input.canonicalIntentOverride ?? plan.canonicalIntent;

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as { id: number; case_id: string; payload_json: string; receipt_json: string } | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      const storedIntent = typeof payload['canonicalIntent'] === 'string' ? payload['canonicalIntent'] : '';
      const storedCwd = typeof payload['frozenCwd'] === 'string' ? foldPathKey(payload['frozenCwd']) : '';
      if (
        payload['action'] === 'start' &&
        storedCwd === foldedCwd &&
        isLegacyCompatibleCanonicalIntent(storedIntent, effectiveCanonicalIntent)
      ) {
        const r = parseJsonObject(existing.receipt_json);
        const runIds = Array.isArray(r['runIds']) ? (r['runIds'] as string[]) : [];
        return {
          accepted: true,
          requestId,
          caseId: String(r['caseId'] ?? existing.case_id),
          template: (r['template'] as CompiledCasePlan['template']) ?? plan.template,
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

    // 决定初始派发成员列表与回合上下文
    let initialMemberIds: readonly string[];
    let initialStage: ProtocolTurnContext['stage'];
    let initialIndependentReview = false;
    let initialRound: number | undefined;
    let initialCycle: number | undefined;
    let needSolicit = false;

    if (plan.template === 'single') {
      initialMemberIds = [plan.members[0]!.id];
      initialStage = 'single';
    } else if (plan.template === 'consult') {
      initialMemberIds = plan.memberIds;
      initialStage = 'consult';
      initialIndependentReview = plan.independentReview;
      needSolicit = true;
    } else if (plan.template === 'review_loop') {
      initialMemberIds = [plan.leadMemberId ?? plan.producers[0]!];
      initialStage = 'implement';
      initialCycle = 0;
      initialRound = 1;
    } else {
      // salon
      if (plan.startMode === 'blind_parallel') {
        initialMemberIds = plan.participants;
        initialStage = 'salon_blind';
        initialRound = 1;
        initialIndependentReview = true;
        needSolicit = true;
      } else {
        initialMemberIds = [plan.participants[0]!];
        initialStage = 'salon_turn';
        initialRound = 1;
      }
    }

    if (plan.maxRuns < initialMemberIds.length) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `maxRuns=${plan.maxRuns} 不足以启动初始 ${initialMemberIds.length} 个成员。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }

    const caseId = input.caseId ?? `case-${crypto.randomUUID()}`;
    const memberById = new Map(plan.members.map((m) => [m.id, m]));
    const isMemberEligibleForCaseThread = (m: CompiledCasePlan['members'][number]): boolean => {
      if (m.adapter !== 'codex-gpt') return false;
      if (plan.template === 'single') return true;
      if (plan.template === 'review_loop') return m.id === (plan.leadMemberId ?? plan.producers[0]);
      if (plan.template === 'salon') return plan.startMode === 'sequential' && m.id === plan.participants[0];
      if (plan.template === 'consult') return plan.independentReview !== true;
      return false;
    };
    const launchSpecs = initialMemberIds.map((id) => {
      const m = memberById.get(id)!;
      const access = plan.template === 'review_loop' ? ('write' as const) : plan.template === 'single' ? m.access : ('read' as const);
      const purpose = plan.template === 'review_loop' ? 'implement' : m.purpose;
      const effectiveMemKey =
        input.memoryKeysByMember && Object.prototype.hasOwnProperty.call(input.memoryKeysByMember, m.id)
          ? input.memoryKeysByMember[m.id]
          : m.memoryKey;
      const effectiveEph = input.effectiveEphemeralByMember?.[m.id] === true;
      const memberTid =
        typeof m.threadId === 'string' && m.threadId.trim().length > 0 ? m.threadId.trim() : null;
      const caseTid =
        typeof plan.threadId === 'string' && plan.threadId.trim().length > 0 ? plan.threadId.trim() : null;
      const pendingThreadId =
        !effectiveEph && m.adapter === 'codex-gpt'
          ? (memberTid ?? (isMemberEligibleForCaseThread(m) ? caseTid : null))
          : null;
      const isForcedBlindConsult =
        initialStage === 'consult' && initialIndependentReview === true;
      const effectiveSessionKey = isForcedBlindConsult
        ? null
        : normalizeSessionResourceKey(m.sessionKey, m.adapter);
      const explicitRunId = input.runIdsByMember?.[m.id];
      return {
        member: m,
        memberId: m.id,
        adapter: m.adapter,
        runId: typeof explicitRunId === 'string' && explicitRunId.length > 0 ? explicitRunId : `run-${crypto.randomUUID()}`,
        access,
        purpose,
        sessionKey: effectiveSessionKey,
        memoryKey: normalizeMemoryResourceKey(effectiveMemKey),
        pendingThreadId,
        effectiveEphemeral: effectiveEph,
        executionSnapshot: input.executionSnapshotsByMember?.[m.id],
      };
    });

    const initialSet = new Set(initialMemberIds);
    const deferredConflictItems = plan.members
      .filter((m) => !initialSet.has(m.id) && !(plan.template === 'review_loop' && plan.reviewers.includes(m.id)) && !(plan.template === 'consult' && plan.independentReview))
      .map((m) => ({
        memberId: m.id,
        adapter: m.adapter,
        sessionKey: normalizeSessionResourceKey(m.sessionKey, m.adapter),
        pendingThreadId:
          m.adapter === 'codex-gpt' && m.ephemeralTriState !== 'ephemeral' && typeof m.threadId === 'string' && m.threadId.trim().length > 0
            ? m.threadId.trim()
            : null,
        memoryKey: null,
      }));
    checkSessionAndMemoryConflicts(db, [...launchSpecs, ...deferredConflictItems], { currentCaseId: caseId });

    const wsRow = ensureWorkspaceForMulti(
      db,
      input.workspace,
      input.workspaceKind ?? 'direct',
      input.baseCommit ?? null,
      input.workspaceLifecycleExtra,
      now,
    );
    const writers = launchSpecs.filter((s) => s.access === 'write');
    if (writers.length > 1) {
      throw new ContractError(ERROR_CODES.BUSY, '同案同检出禁止并发多写。', { reason: 'workspace_busy' });
    }
    if (writers.length === 1) {
      assertWriteLockAvailable(db, caseId, input.workspace);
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
      pendingWakes: [],
      ...(plan.entryPaths ? { entryPaths: [...plan.entryPaths] } : {}),
      ...(plan.imagePaths ? { imagePaths: [...plan.imagePaths] } : {}),
      ...(plan.scope ? { scope: [...plan.scope] } : {}),
      ...(plan.sourceRunId ? { sourceRunId: plan.sourceRunId } : {}),
      ...(plan.sourceMode ? { sourceMode: plan.sourceMode } : {}),
      ...(input.executionSnapshotsByMember && Object.keys(input.executionSnapshotsByMember).length > 0
        ? { memberExecutionSnapshots: input.executionSnapshotsByMember }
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

    const topEphTri =
      input.planInput.ephemeralTriState ??
      (input.planInput.ephemeral === true
        ? 'ephemeral'
        : input.planInput.ephemeral === false
          ? 'persistent'
          : 'unspecified');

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
        turnContext,
        ephemeralTriState: effectiveEphTri,
        ...(resolvedEphFlag !== undefined ? { ephemeral: resolvedEphFlag } : {}),
        ...(spec.member.threadId ? { threadId: spec.member.threadId } : {}),
      };
      const execJson = spec.executionSnapshot ? JSON.stringify(spec.executionSnapshot) : '{}';
      const initBindingJson = spec.pendingThreadId
        ? JSON.stringify({ pendingThreadId: spec.pendingThreadId })
        : '{}';
      db.prepare(
        `INSERT INTO runs (
           id, case_id, segment, trigger_post_id, member_id, workspace_id,
           adapter, purpose, access, instance_id,
           input_json, execution_json, binding_json,
           session_key, memory_key, turn_id,
           status, reason, send_state, activity_text, result_json,
           created_at, started_at, updated_at, ended_at, released_at
         ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'starting', NULL, 'none', NULL, NULL, ?, NULL, ?, NULL, NULL)`,
      ).run(
        spec.runId,
        caseId,
        triggerPostId,
        spec.member.id,
        wsRow.id,
        spec.member.adapter,
        spec.purpose,
        spec.access,
        instanceId,
        JSON.stringify(runInputPayload),
        execJson,
        initBindingJson,
        spec.sessionKey,
        spec.memoryKey,
        now,
        now,
      );
    }

    if (writers.length === 1) {
      const lockRes = db
        .prepare(
          `UPDATE workspaces
           SET writer_run_id = ?, owner_case_id = ?, updated_at = ?
           WHERE id = ? AND writer_run_id IS NULL AND (owner_case_id IS NULL OR owner_case_id = ?)`,
        )
        .run(writers[0]!.runId, caseId, now, wsRow.id, caseId);
      if (Number(lockRes.changes) !== 1) {
        throw new ContractError(ERROR_CODES.BUSY, '工作区写锁竞争失败。', { reason: 'workspace_busy' });
      }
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
        replayed: true,
      };
    }

    const caseRow = db
      .prepare(`SELECT id, state, segment, revision, current_v FROM cases WHERE id = ?`)
      .get(caseId) as { id: string; state: string; segment: number; revision: number; current_v: number } | undefined;
    if (!caseRow) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    if (input.expectedRevision !== undefined && caseRow.revision !== input.expectedRevision) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, 'expectedRevision 不匹配。', {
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

    const vis = buildBlindVisibilityContext(db, caseId);
    const bb = vis.blockingBlind;
    if (bb.state === 'in_flight') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审仍在途，禁止公开。', { reason: 'blind_review_pending' });
    }
    if (bb.state === 'failed_incomplete') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审缺卷未齐，禁止公开。', { reason: 'blind_review_incomplete' });
    }
    if (bb.state !== 'ready_to_publish' || bb.solicitPostId === null) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前无待公开的齐卷盲审。', { reason: 'no_ready_blind_review' });
    }
    const targetQ = input.solicitPostId ?? bb.solicitPostId;
    if (targetQ !== bb.solicitPostId) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `目标征询 ${targetQ} 与当前可公开征询 ${bb.solicitPostId} 不一致。`, {
        reason: 'stale_blind_solicit',
      });
    }

    const solicitRow = db
      .prepare(`SELECT id, to_members_json, payload_json FROM posts WHERE id = ? AND case_id = ?`)
      .get(targetQ, caseId) as { id: number; to_members_json: string | null; payload_json: string } | undefined;
    if (!solicitRow) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到征询帖：${targetQ}`);
    const solicitPayload = parseJsonObject(solicitRow.payload_json);
    const deliveryPostId = typeof solicitPayload['deliveryPostId'] === 'number' ? solicitPayload['deliveryPostId'] : undefined;

    const replyRows = db
      .prepare(
        `SELECT id, from_member, source_run_id, payload_json FROM posts
         WHERE case_id = ? AND kind = 'reply' AND ref_post_id = ? ORDER BY id ASC`,
      )
      .all(caseId, targetQ) as Array<{ id: number; from_member: string; source_run_id: string | null; payload_json: string }>;

    const replyPostIds = replyRows.map((r) => r.id);
    const replies = replyRows.map((r) => ({
      postId: r.id,
      memberId: r.from_member,
      runId: r.source_run_id,
      payload: parseJsonObject(r.payload_json),
    }));

    const gatherRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'gather', NULL, ?, ?, NULL, NULL, ?, NULL, ?)`,
      )
      .run(
        caseId,
        caseRow.segment,
        JSON.stringify(parseJsonArray<string>(solicitRow.to_members_json)),
        targetQ,
        JSON.stringify({
          kind: 'gather',
          solicitPostId: targetQ,
          ...(deliveryPostId ? { deliveryPostId } : {}),
          independentReview: true,
          replyPostIds,
          replies,
        }),
        now,
      );
    const broadcastPostId = Number(gatherRes.lastInsertRowid);

    const nextRevision = caseRow.revision + 1;
    const stageRaw = typeof solicitPayload['stage'] === 'string' ? solicitPayload['stage'] : 'review';
    const exitFact = buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'published',
      anchor: {
        stage: stageRaw === 'salon_blind' || stageRaw === 'consult' ? stageRaw : 'review',
        ...(deliveryPostId ? { deliveryPostId } : {}),
        solicitPostId: targetQ,
        broadcastPostId,
      },
    });

    db.prepare(`UPDATE cases SET state = 'waiting', reason = 'published', revision = ?, updated_at = ? WHERE id = ?`).run(
      nextRevision,
      now,
      caseId,
    );

    const waitId = `${caseId}.s${caseRow.segment}`;
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      action: 'publish' as const,
      state: 'waiting' as const,
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      solicitPostId: targetQ,
      broadcastPostId,
      replyPostIds,
      exit: exitFact,
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, ?, NULL, ?, ?, ?, ?)`,
    ).run(
      caseId,
      caseRow.segment,
      broadcastPostId,
      requestId,
      JSON.stringify({ action: 'publish', canonicalIntent: intentStr, solicitPostId: targetQ, broadcastPostId, exit: exitFact }),
      JSON.stringify(receipt),
      now,
    );

    return { ...receipt, replayed: false };
  });
}
