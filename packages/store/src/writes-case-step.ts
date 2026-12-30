// packages/store/src/writes-case-step.ts — V6 协作房间 step 四步线性单事务管线

import {
  ContractError,
  ERROR_CODES,
  STEP_MESSAGE_MAX_CHARS,
  assertNoBorrowedPersistentInBlindBatch,
  canonicalIntent,
  computeReworkCycleStats,
  isActiveRunStatus,
  parseV6RoomConfig,
  reconstructPlanFromV6Room,
  resolveDynamicCanAskForRoster,
  resolveStepPlan,
  type CaseState,
  type CaseTemplate,
  type CompiledCasePlan,
  type PeerMode,
  type ResolvedStepPlan,
  type StepLaunchPlan,
  type StepNextAction,
  type TurnStage,
  type TurnVia,
  type V6RemovedMemberAudit,
  type V6RoomConfig,
  type V6SeatSpec,
} from '@ovsr/protocol';
import type { RealpathResolver } from '@ovsr/platform';
import {
  parseJsonArray,
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { preResolveWorkspaceAliasesRead } from './workspace-lookup.ts';
import {
  loadAndBuildGatherBroadcastForSolicit,
  publishBlindSolicitInTx,
} from './gather-broadcast.ts';
import { parseReturnHolds } from './return-holds.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import {
  allocateDefaultSeatId,
  buildSeatInTx,
  normalizeSeatId,
  openV6RoomTx,
  serializeV6MemberForCanonicalIntent,
  validateRoomRosterPolicy,
  type OpenV6RoomInput,
  type OpenV6RoomResult,
  type V6RoomMemberInput,
} from './writes-case-open.ts';
import {
  reserveCaseRunsInCurrentTx,
  type ReserveCaseRunsCoreInput,
} from './writes-case-reserve.ts';
import { buildDefaultStepReserveInput } from './writes-case-step-reserve.ts';
import {
  buildLastRunResumeHint,
  buildSalonResumeHint,
  findValidReviewGatherForDelivery,
  loadEffectiveDeliveryForCase,
  loadIncompleteBlindSolicit,
  loadLatestSegmentExitFact,
  resolveCurrentSolicitFlags,
  type ResumeRunRow,
} from './writes-resume-context.ts';
import { releaseWorkerLeaseInTx } from './writes-worker-lease.ts';

export {
  openV6RoomTx,
  type OpenV6RoomInput,
  type OpenV6RoomResult,
  type V6RoomMemberInput,
};

export interface StepV6RoomInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision: number;
  readonly instanceId?: string;
  readonly addMembers?: readonly V6RoomMemberInput[];
  readonly removeMembers?: readonly string[];
  readonly extraRuns?: number;
  readonly publish?: boolean;
  readonly blind?: boolean;
  readonly next?: StepNextAction;
  readonly message?: string;
  readonly targetMembers?: readonly string[];
  readonly reason?: string;
  /** 可选自定义后继预留构造器（由 Sidecar 注入会话复用与目录装配；省略时按内置默认预留）。 */
  readonly buildReserveInput?: (ctx: {
    readonly caseId: string;
    readonly segment: number;
    readonly rosterRevision: number;
    readonly plan: CompiledCasePlan;
    readonly stepPlan: StepLaunchPlan;
    readonly directivePostId?: number;
    readonly publishedBroadcastPostId?: number;
  }) => ReserveCaseRunsCoreInput | null;
  readonly resolveReal?: RealpathResolver;
  readonly now?: string;
}

export interface StepV6RoomResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly action: 'step';
  readonly executed: boolean;
  readonly state: CaseState;
  readonly revision: number;
  readonly rosterRevision: number;
  readonly segment: number;
  readonly previousSegment: number;
  readonly waitId: string;
  readonly extraRuns: number;
  readonly plan: ResolvedStepPlan;
  readonly directivePostId?: number;
  readonly runIds?: readonly string[];
  readonly broadcastPostId?: number;
  readonly incomplete?: boolean;
  readonly missingMembers?: readonly string[];
  readonly replayed: boolean;
}

/**
 * V6 协作房间 step 四步线性单事务管线：
 * 1. 核幂等、V6 Room、expectedRevision、state='waiting' 与全房零 released_at IS NULL 占位；
 * 2. removeMembers（归还租约记 removedMemberIds）-> addMembers（禁复用已移除 ID、单调 slotIndex、借入租约）-> 重解析全员 canAsk 并递增 rosterRevision；
 * 3. 单源 resolveStepPlan + 可选 publish 唯一 gather 广播；
 * 4. 若 launch：复检零借入进盲审、段结转退还 return_holds_json 回 remaining_runs 置 '{}'、保 current_v/reworks_used、冻结 rosterRevision、segment+1/state='running'，回执 executed: true；否则 mutate_only 保持 waiting/segment 不变、executed: false。
 */
export function stepV6RoomTx(
  db: SqliteDatabaseLike,
  input: StepV6RoomInput,
): StepV6RoomResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();

  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'step 必须提供 expectedRevision >= 1。', {
      reason: 'invalid_expected_revision',
    });
  }
  let normalizedMessage: string | undefined;
  if (input.message !== undefined) {
    if (
      typeof input.message !== 'string' ||
      input.message.length < 1 ||
      input.message.length > STEP_MESSAGE_MAX_CHARS ||
      input.message.trim().length === 0
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `step.message 长度必须为 1–${STEP_MESSAGE_MAX_CHARS} 字符且不能为空白。`,
        { reason: 'invalid_message' },
      );
    }
    normalizedMessage = input.message.trim();
  }

  const intentStr = canonicalIntent({
    action: 'step',
    caseId,
    ...(input.removeMembers && input.removeMembers.length > 0 ? { removeMembers: [...input.removeMembers] } : {}),
    ...(input.addMembers && input.addMembers.length > 0
      ? { addMembers: input.addMembers.map((m) => serializeV6MemberForCanonicalIntent(m)) }
      : {}),
    ...(input.extraRuns !== undefined ? { extraRuns: input.extraRuns } : {}),
    ...(input.publish === true ? { publish: true } : {}),
    ...(input.blind === true ? { blind: true } : {}),
    ...(input.next !== undefined ? { next: input.next } : {}),
    ...(normalizedMessage !== undefined ? { message: normalizedMessage } : {}),
    ...(input.targetMembers !== undefined ? { targetMembers: [...input.targetMembers] } : {}),
  });

  const preResolved = preResolveWorkspaceAliasesRead(db, {
    resolveReal: input.resolveReal,
  });

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as
      | { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string }
      | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      if (payload['action'] !== 'step' || payload['canonicalIntent'] !== intentStr) {
        throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但 step 意图不一致。`, {
          reason: 'idempotency_mismatch',
        });
      }
      const r = parseJsonObject(existing.receipt_json);
      const seg = Number(r['segment'] ?? existing.segment);
      return {
        accepted: true,
        requestId,
        caseId: String(r['caseId'] ?? existing.case_id),
        action: 'step',
        executed: r['executed'] === true,
        state: (r['state'] as CaseState) ?? (r['executed'] === true ? 'running' : 'waiting'),
        revision: Number(r['revision'] ?? 1),
        rosterRevision: Number(r['rosterRevision'] ?? 1),
        segment: seg,
        previousSegment: Number(r['previousSegment'] ?? seg),
        waitId: String(r['waitId'] ?? `${existing.case_id}.s${seg}`),
        extraRuns: Number(r['extraRuns'] ?? 0),
        plan: r['plan'] as ResolvedStepPlan,
        ...(typeof r['directivePostId'] === 'number' ? { directivePostId: r['directivePostId'] } : {}),
        ...(Array.isArray(r['runIds']) ? { runIds: r['runIds'] as string[] } : {}),
        ...(typeof r['broadcastPostId'] === 'number' ? { broadcastPostId: r['broadcastPostId'] } : {}),
        ...(r['incomplete'] === true ? { incomplete: true } : {}),
        ...(Array.isArray(r['missingMembers']) ? { missingMembers: r['missingMembers'] as string[] } : {}),
        replayed: true,
      };
    }

    const caseRow = db
      .prepare(
        `SELECT id, template, brief, title, config_json, members_json, state, reason,
                revision, segment, remaining_runs, return_holds_json, current_v, current_q
         FROM cases WHERE id = ?`,
      )
      .get(caseId) as
      | {
          id: string;
          template: CaseTemplate;
          brief: string;
          title: string;
          config_json: string;
          members_json: string;
          state: CaseState;
          reason: string | null;
          revision: number;
          segment: number;
          remaining_runs: number;
          return_holds_json: string;
          current_v: number;
          current_q: number;
        }
      | undefined;

    if (!caseRow) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    const config = parseJsonObject(caseRow.config_json);
    const v6Room = parseV6RoomConfig(config['v6']);
    if (!v6Room) {
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        `Case ${caseId} 为历史 V5 存量行（无 v6 房间元数据），仅支持只读、close 与 release。`,
        { reason: 'legacy_v5_case_readonly', details: { caseId } },
      );
    }
    if (caseRow.revision !== input.expectedRevision) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        {
          reason: 'revision_mismatch',
          details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision },
        },
      );
    }
    if (caseRow.state !== 'waiting') {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `仅 waiting 状态的房间允许执行 step，当前为 ${caseRow.state}。`,
        { reason: 'case_not_waiting' },
      );
    }

    const unreleasedRows = db
      .prepare(
        `SELECT id, status, member_id FROM runs
         WHERE case_id = ? AND released_at IS NULL
         ORDER BY created_at ASC, id ASC`,
      )
      .all(caseId) as Array<{ id: string; status: string; member_id: string }>;
    const activeRunIds = unreleasedRows.filter((r) => isActiveRunStatus(r.status)).map((r) => r.id);
    const unresolvedRunIds = unreleasedRows.filter((r) => !isActiveRunStatus(r.status)).map((r) => r.id);
    if (activeRunIds.length > 0) {
      throw new ContractError(ERROR_CODES.BUSY, '房间仍有活跃运行未结束，禁止执行 step。', {
        reason: 'case_has_active_runs',
        details: {
          conflictingRunIds: activeRunIds,
          next: 'wait',
          ...(unresolvedRunIds.length > 0 ? { unresolvedRunIds } : {}),
        },
      });
    }
    if (unresolvedRunIds.length > 0) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '房间存在未释放的 unknown 运行占位，请先执行 release。', {
        reason: 'unresolved_runs',
        details: { unresolvedRunIds, next: 'release' },
      });
    }

    // 2. 调席：removeMembers -> addMembers -> 重解析全员 canAsk 并递增 rosterRevision
    const currentSeats = parseJsonArray<V6SeatSpec>(caseRow.members_json);
    const peerMode: PeerMode = config['peerMode'] === 'end_turn' ? 'end_turn' : 'inline';
    const nextInlineSlotRef = { value: v6Room.nextInlineSlot };
    const removedIds = [...v6Room.removedMemberIds];
    const removedAudit: V6RemovedMemberAudit[] = [...(v6Room.removedMembers ?? [])];
    const removedLowerSet = new Set(removedIds.map((id) => id.toLowerCase()));
    const existingSnaps =
      config['memberExecutionSnapshots'] &&
      typeof config['memberExecutionSnapshots'] === 'object' &&
      !Array.isArray(config['memberExecutionSnapshots'])
        ? { ...(config['memberExecutionSnapshots'] as Record<string, Readonly<Record<string, unknown>>>) }
        : {};

    const workingSeats = [...currentSeats];
    const removeList = input.removeMembers ?? [];
    const addList = input.addMembers ?? [];
    const hasRosterChanges = removeList.length > 0 || addList.length > 0;

    for (const rawRemoveId of removeList) {
      const idx = workingSeats.findIndex((s) => s.id === rawRemoveId);
      if (idx < 0) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `待移除成员不在当前名册中：${rawRemoveId}`, {
          reason: 'unknown_member_id',
          details: { memberId: rawRemoveId },
        });
      }
      const removed = workingSeats.splice(idx, 1)[0]!;
      if (removed.seatKind === 'borrowed' && removed.workerInstanceId) {
        releaseWorkerLeaseInTx(db, { workerId: removed.workerInstanceId, roomId: caseId, now });
      }
      if (!removedLowerSet.has(removed.id.toLowerCase())) {
        removedIds.push(removed.id);
        removedLowerSet.add(removed.id.toLowerCase());
      }
      removedAudit.push({
        id: removed.id,
        seatKind: removed.seatKind,
        role: removed.role,
        profile: removed.profile,
        adapter: removed.adapter,
        ...(removed.workerInstanceId ? { workerInstanceId: removed.workerInstanceId } : {}),
        ...(removed.slotIndex !== undefined ? { slotIndex: removed.slotIndex } : {}),
        removedAt: now,
        removedAtRevision: caseRow.revision + 1,
      });
    }

    const survivingLowerSet = new Set(workingSeats.map((s) => s.id.toLowerCase()));
    const explicitAddLowerSet = new Set<string>();
    for (const rawAdd of addList) {
      if (rawAdd.id !== undefined) {
        const explicitId = normalizeSeatId(rawAdd.id, 1);
        const lower = explicitId.toLowerCase();
        if (removedLowerSet.has(lower)) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `禁止复用本房间已移除的成员 ID：${explicitId}（请使用全新 memberId）。`,
            { reason: 'member_id_already_used', details: { memberId: explicitId } },
          );
        }
        if (survivingLowerSet.has(lower) || explicitAddLowerSet.has(lower)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `新增成员 ID 与当前在册成员重复：${explicitId}`, {
            reason: 'duplicate_member_id',
            details: { memberId: explicitId },
          });
        }
        explicitAddLowerSet.add(lower);
      }
    }
    const occupiedLowerSet = new Set<string>([
      ...survivingLowerSet,
      ...removedLowerSet,
      ...explicitAddLowerSet,
    ]);
    let autoIdCursor = 1;
    for (const rawAdd of addList) {
      const seatId =
        rawAdd.id !== undefined
          ? normalizeSeatId(rawAdd.id, 1)
          : allocateDefaultSeatId(occupiedLowerSet, autoIdCursor);
      if (rawAdd.id === undefined) {
        const lower = seatId.toLowerCase();
        occupiedLowerSet.add(lower);
        const mNum = /^m(\d+)$/.exec(lower);
        if (mNum) autoIdCursor = Number(mNum[1]) + 1;
      }
      workingSeats.push(
        buildSeatInTx(db, {
          raw: rawAdd,
          seatId,
          index: workingSeats.length,
          template: caseRow.template,
          peerMode,
          roomId: caseId,
          segment: caseRow.segment + 1,
          nextInlineSlotRef,
          now,
          snapshotsOut: existingSnaps,
        }),
      );
    }

    if (hasRosterChanges) {
      validateRoomRosterPolicy(caseRow.template, workingSeats);
    }
    const finalSeats = hasRosterChanges
      ? resolveDynamicCanAskForRoster(workingSeats, caseRow.template)
      : workingSeats;
    const nextRosterRevision = hasRosterChanges ? v6Room.rosterRevision + 1 : v6Room.rosterRevision;
    const nextV6Room: V6RoomConfig = {
      ...v6Room,
      nextInlineSlot: nextInlineSlotRef.value,
      rosterRevision: nextRosterRevision,
      removedMemberIds: Object.freeze(removedIds),
      ...(removedAudit.length > 0 ? { removedMembers: Object.freeze(removedAudit) } : {}),
    };
    const nextConfig: Record<string, unknown> = {
      ...config,
      v6: nextV6Room,
      ...(Object.keys(existingSnaps).length > 0 ? { memberExecutionSnapshots: existingSnaps } : {}),
    };

    // 3. 单源 step-plan 规划
    const finalPlan = reconstructPlanFromV6Room({
      template: caseRow.template,
      brief: caseRow.brief,
      title: caseRow.title,
      config: nextConfig,
      members: finalSeats as unknown as readonly Readonly<Record<string, unknown>>[],
    });

    const vis = buildBlindVisibilityContext(db, caseId, caseRow.state);
    const exitFact = loadLatestSegmentExitFact(
      db,
      caseId,
      caseRow.segment,
      caseRow.reason,
      caseRow.template,
      config,
    );
    const lastDelivery = loadEffectiveDeliveryForCase(db, caseId, caseRow.current_v, vis);
    const validGatherForCurrentV = findValidReviewGatherForDelivery(db, caseId, lastDelivery?.postId ?? null);
    const solicitFlags = resolveCurrentSolicitFlags(db, caseId, caseRow.current_q, exitFact);
    const incompleteBlindSolicit = loadIncompleteBlindSolicit(
      db,
      caseId,
      vis,
      exitFact,
      lastDelivery,
      caseRow.current_q,
      solicitFlags,
    );
    const allRuns = db
      .prepare(
        `SELECT id, segment, trigger_post_id, member_id, access, purpose, input_json, status
         FROM runs WHERE case_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(caseId) as Array<ResumeRunRow & { readonly segment: number }>;
    const cycleStats = computeReworkCycleStats(
      allRuns.map((r) => {
        const inp = parseJsonObject(r.input_json);
        return {
          turnContext: inp['turnContext'] as { stage?: TurnStage; via?: TurnVia; cycle?: number } | undefined,
          purpose: r.purpose,
          status: r.status,
        };
      }),
    );
    const lastRunHint = buildLastRunResumeHint(db, allRuns, exitFact);
    const salonHint = buildSalonResumeHint(
      db,
      caseId,
      caseRow.current_q,
      finalPlan,
      allRuns,
      exitFact,
      vis,
    );
    let refundableHoldRuns = 0;
    for (const amt of Object.values(parseReturnHolds(caseRow.return_holds_json))) {
      if (typeof amt === 'number' && Number.isInteger(amt) && amt > 0) refundableHoldRuns += amt;
    }

    const publishableBroadcast =
      vis.blockingBlind.solicitPostId !== null
        ? loadAndBuildGatherBroadcastForSolicit(db, caseId, vis.blockingBlind.solicitPostId)
        : null;
    const publishableSolicit = publishableBroadcast
      ? {
          solicitPostId: publishableBroadcast.solicitPostId,
          stage: publishableBroadcast.stage,
          ...(publishableBroadcast.deliveryPostId !== undefined
            ? { deliveryPostId: publishableBroadcast.deliveryPostId }
            : {}),
          ...(publishableBroadcast.cycle !== undefined ? { cycle: publishableBroadcast.cycle } : {}),
          ...(publishableBroadcast.round !== undefined ? { round: publishableBroadcast.round } : {}),
          hasValidReply: publishableBroadcast.replyPostIds.length > 0,
        }
      : null;

    const resolvedPlan = resolveStepPlan({
      plan: finalPlan,
      v6Room: nextV6Room,
      caseState: caseRow.state,
      currentV: caseRow.current_v,
      currentQ: caseRow.current_q,
      remainingRuns: caseRow.remaining_runs,
      refundableHoldRuns,
      activeRunIds,
      unresolvedRunIds,
      exitFact,
      blockingBlind: vis.blockingBlind,
      incompleteBlindSolicit,
      publishableSolicit,
      lastDelivery,
      validGatherForCurrentV,
      lastRun: lastRunHint,
      salon: salonHint,
      nextReworkCycle: cycleStats.nextCycle,
      ...(solicitFlags.currentSolicitBlind !== undefined
        ? { currentSolicitBlind: solicitFlags.currentSolicitBlind }
        : {}),
      ...(solicitFlags.currentSolicitPublished !== undefined
        ? { currentSolicitPublished: solicitFlags.currentSolicitPublished }
        : {}),
      hasRosterChanges,
      publish: input.publish,
      blind: input.blind,
      next: input.next,
      message: normalizedMessage,
      targetMembers: input.targetMembers,
      extraRuns: input.extraRuns,
    });

    const effectiveInstanceId =
      typeof input.instanceId === 'string' && input.instanceId.trim().length > 0
        ? input.instanceId.trim()
        : undefined;
    if (resolvedPlan.kind === 'launch' && !effectiveInstanceId) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'step 执行 launch 阶段必须提供有效的 instanceId，禁止落盘无 Run 的空执行段。',
        { reason: 'instance_id_required' },
      );
    }

    let broadcastPostId: number | undefined;
    let publishedIncomplete: boolean | undefined;
    let publishedMissingMembers: readonly string[] | undefined;
    let publishedExitFact: unknown;
    const publishTargetQ = resolvedPlan.publishSolicitPostId;
    if (resolvedPlan.publish === true && publishTargetQ !== undefined) {
      const published = publishBlindSolicitInTx(db, {
        caseId,
        segment: caseRow.segment,
        revision: caseRow.revision,
        solicitPostId: publishTargetQ,
        now,
      });
      broadcastPostId = published.broadcastPostId;
      publishedExitFact = published.exitFact;
      if (published.incomplete) {
        publishedIncomplete = true;
        publishedMissingMembers = published.missingMembers;
      }
    }

    const nextRevision = caseRow.revision + 1;

    if (resolvedPlan.kind === 'mutate_only') {
      db.prepare(
        `UPDATE cases
         SET config_json = ?, members_json = ?, revision = ?, remaining_runs = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify(nextConfig),
        JSON.stringify(finalSeats),
        nextRevision,
        caseRow.remaining_runs + resolvedPlan.extraRuns,
        now,
        caseId,
      );

      const waitId = `${caseId}.s${caseRow.segment}`;
      const receipt = {
        accepted: true as const,
        requestId,
        caseId,
        action: 'step' as const,
        executed: false as const,
        state: 'waiting' as const,
        revision: nextRevision,
        rosterRevision: nextRosterRevision,
        segment: caseRow.segment,
        previousSegment: caseRow.segment,
        waitId,
        extraRuns: resolvedPlan.extraRuns,
        plan: resolvedPlan,
        ...(broadcastPostId !== undefined ? { broadcastPostId } : {}),
        ...(publishedIncomplete ? { incomplete: true, missingMembers: publishedMissingMembers } : {}),
        ...(publishedExitFact ? { exit: publishedExitFact } : {}),
      };
      db.prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'control', NULL, NULL, ?, NULL, ?, ?, ?, ?)`,
      ).run(
        caseId,
        caseRow.segment,
        broadcastPostId ?? null,
        requestId,
        JSON.stringify({
          action: 'step',
          executed: false,
          rosterRevision: nextRosterRevision,
          canonicalIntent: intentStr,
          plan: resolvedPlan,
          ...(publishedExitFact ? { exit: publishedExitFact } : {}),
        }),
        JSON.stringify(receipt),
        now,
      );
      return { ...receipt, replayed: false };
    }

    const effectiveStepPlan: StepLaunchPlan =
      broadcastPostId !== undefined &&
      resolvedPlan.broadcastPostId === undefined &&
      (resolvedPlan.launchKind === 'rework' || resolvedPlan.stage === 'salon_turn')
        ? {
            ...resolvedPlan,
            broadcastPostId,
            ...(resolvedPlan.solicitPostId === undefined && publishTargetQ !== undefined
              ? { solicitPostId: publishTargetQ }
              : {}),
          }
        : resolvedPlan;

    if (effectiveStepPlan.blind) {
      assertNoBorrowedPersistentInBlindBatch(finalPlan, effectiveStepPlan.targetMembers);
    }

    const previousSegment = caseRow.segment;
    const nextSegment = previousSegment + 1;
    const nextRemaining = caseRow.remaining_runs + effectiveStepPlan.extraRuns + refundableHoldRuns;
    const waitId = `${caseId}.s${nextSegment}`;

    db.prepare(
      `UPDATE cases
       SET state = 'running', reason = NULL, revision = ?, segment = ?,
           remaining_runs = ?, return_holds_json = '{}',
           config_json = ?, members_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      nextRevision,
      nextSegment,
      nextRemaining,
      JSON.stringify(nextConfig),
      JSON.stringify(finalSeats),
      now,
      caseId,
    );

    const ctrlRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'control', NULL, NULL, ?, NULL, ?, ?, '{}', ?)`,
      )
      .run(
        caseId,
        nextSegment,
        broadcastPostId ?? null,
        requestId,
        JSON.stringify({
          action: 'step',
          executed: true,
          rosterRevision: nextRosterRevision,
          canonicalIntent: intentStr,
          ...(normalizedMessage !== undefined ? { message: normalizedMessage } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
          plan: effectiveStepPlan,
        }),
        now,
      );
    const controlPostId = Number(ctrlRes.lastInsertRowid);
    const directivePostId = normalizedMessage !== undefined ? controlPostId : undefined;

    const reserveInput = input.buildReserveInput
      ? input.buildReserveInput({
          caseId,
          segment: nextSegment,
          rosterRevision: nextRosterRevision,
          plan: finalPlan,
          stepPlan: effectiveStepPlan,
          ...(directivePostId !== undefined ? { directivePostId } : {}),
          ...(broadcastPostId !== undefined ? { publishedBroadcastPostId: broadcastPostId } : {}),
        })
      : buildDefaultStepReserveInput({
          db,
          caseId,
          segment: nextSegment,
          instanceId: effectiveInstanceId!,
          rosterRevision: nextRosterRevision,
          plan: finalPlan,
          stepPlan: effectiveStepPlan,
          ...(directivePostId !== undefined ? { directivePostId } : {}),
          ...(broadcastPostId !== undefined ? { publishedBroadcastPostId: broadcastPostId } : {}),
        });

    if (!reserveInput || !Array.isArray(reserveInput.runs) || reserveInput.runs.length < 1) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'step 执行 launch 阶段必须预留至少 1 条 Run，禁止提交空执行段。',
        { reason: 'empty_launch_reservation' },
      );
    }
    if (typeof reserveInput.instanceId !== 'string' || reserveInput.instanceId.trim().length === 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'step 预留批次缺少有效的 instanceId，已回滚空执行段。',
        { reason: 'instance_id_required' },
      );
    }

    const reserved = reserveCaseRunsInCurrentTx(
      db,
      {
        id: caseRow.id,
        template: caseRow.template,
        state: 'running',
        revision: nextRevision,
        segment: nextSegment,
        remaining_runs: nextRemaining,
        return_holds_json: '{}',
        config_json: JSON.stringify(nextConfig),
        members_json: JSON.stringify(finalSeats),
        current_q: caseRow.current_q,
      },
      { ...reserveInput, preResolved },
      now,
    );
    if (reserved.reservedRunIds.length < 1) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'step 执行 launch 阶段未产出任何 Run，已回滚空执行段。',
        { reason: 'empty_launch_reservation' },
      );
    }
    const reservedRunIds = reserved.reservedRunIds;

    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      action: 'step' as const,
      executed: true as const,
      state: 'running' as const,
      revision: nextRevision,
      rosterRevision: nextRosterRevision,
      segment: nextSegment,
      previousSegment,
      waitId,
      extraRuns: effectiveStepPlan.extraRuns,
      plan: effectiveStepPlan,
      ...(directivePostId !== undefined ? { directivePostId } : {}),
      runIds: reservedRunIds,
      ...(broadcastPostId !== undefined ? { broadcastPostId } : {}),
      ...(publishedIncomplete ? { incomplete: true, missingMembers: publishedMissingMembers } : {}),
    };
    db.prepare(`UPDATE posts SET receipt_json = ? WHERE id = ?`).run(JSON.stringify(receipt), controlPostId);
    return { ...receipt, replayed: false };
  });
}
