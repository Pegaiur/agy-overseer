// packages/store/src/writes-resume.ts — 单事务 resumeCaseTx（全路径经唯一 resolveResumePlan 含 publish、v0 保护与完整上下文装配）

import {
  ContractError,
  ERROR_CODES,
  RESUME_MESSAGE_MAX_CHARS,
  canonicalIntent,
  compileCasePlan,
  computeReworkCycleStats,
  isResumeHistoryScope,
  isResumeMessageScope,
  resolveResumePlan,
  type CaseState,
  type CaseTemplate,
  type RawCaseMemberInput,
  type ResolvedResumePlan,
  type ResumeHistoryScope,
  type ResumeMessageScope,
  type ResumeNextAction,
  type TurnStage,
  type TurnVia,
} from '@ovsr/protocol';
import {
  parseJsonArray,
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { parseReturnHolds, refundReturnHold, serializeReturnHolds } from './return-holds.ts';
import { publishBlindSolicitInTx } from './gather-broadcast.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import {
  reserveCaseRunsInCurrentTx,
  type ReserveCaseRunsInput,
} from './writes-case-reserve.ts';
import { queryUnresolvedUnknownRunIds } from './writes-primitives.ts';
import {
  buildLastRunResumeHint,
  buildSalonResumeHint,
  findValidReviewGatherForDelivery,
  inspectPendingReturnHolds,
  loadEffectiveDeliveryForCase,
  loadIncompleteBlindSolicit,
  loadLastFailedReviewMembers,
  loadLatestSegmentExitFact,
  loadSegmentConfirmedResumePlan,
  resolveCurrentSolicitFlags,
  type ResumeRunRow,
} from './writes-resume-context.ts';
import { loadSelfOnlyResumeContext } from './writes-resume-self-only.ts';

export interface ResumeCaseInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision: number;
  readonly next?: ResumeNextAction;
  readonly message?: string;
  readonly messageScope?: ResumeMessageScope;
  readonly historyScope?: ResumeHistoryScope;
  readonly extraRuns?: number;
  readonly targetMembers?: readonly string[];
  readonly reason?: string;
  /** 可选单事务后继预留构建器：与 resumeCaseTx 共用同一 BEGIN IMMEDIATE 事务，失败整笔回滚零副作用。 */
  readonly buildReserveInput?: (ctx: {
    readonly caseId: string;
    readonly segment: number;
    readonly plan: ResolvedResumePlan;
    readonly directivePostId?: number;
  }) => ReserveCaseRunsInput | null;
  readonly now?: string;
}

export interface ResumeCaseResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly action: 'resume';
  readonly state: CaseState;
  readonly revision: number;
  readonly segment: number;
  readonly previousSegment: number;
  readonly waitId: string;
  readonly extraRuns: number;
  readonly next: ResumeNextAction;
  readonly directivePostId?: number;
  readonly messageScope?: ResumeMessageScope;
  readonly historyScope?: ResumeHistoryScope;
  readonly reason?: string;
  readonly plan: ResolvedResumePlan;
  readonly runIds?: readonly string[];
  readonly broadcastPostId?: number;
  readonly incomplete?: boolean;
  readonly missingMembers?: readonly string[];
  readonly replayed: boolean;
}

/**
 * 单事务恢复 Case（action='resume'）：
 * - 全路径（含 next='publish'）统一经唯一 resolveResumePlan 校验 unresolved_runs、targetMembers、extraRuns、message 与盲审三态；
 * - 历史缺失 protocolVersion 严格按 v0 处理（绝不误升为 v1）；
 * - 完整装配有效交付 V、真实评审 Q 广播、Salon 轮次席位、失败评审原名册、ask_reply 溯源与待返航 hold。
 */
export function resumeCaseTx(db: SqliteDatabaseLike, input: ResumeCaseInput): ResumeCaseResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();
  const normalizedReason =
    typeof input.reason === 'string' && input.reason.trim().length > 0
      ? input.reason.trim()
      : undefined;

  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'resume 必须提供 expectedRevision >= 1。', {
      reason: 'invalid_expected_revision',
    });
  }
  if (input.messageScope !== undefined && !isResumeMessageScope(input.messageScope)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '无效的 resume.messageScope（仅允许 turn / public / brief）。',
      { reason: 'invalid_message_scope' },
    );
  }
  if (input.historyScope !== undefined && !isResumeHistoryScope(input.historyScope)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 resume.historyScope：${String(input.historyScope)}（仅允许 self_only）。`,
      { reason: 'invalid_history_scope' },
    );
  }
  let normalizedMessage: string | undefined;
  if (input.message !== undefined) {
    if (
      typeof input.message !== 'string' ||
      input.message.length < 1 ||
      input.message.length > RESUME_MESSAGE_MAX_CHARS ||
      input.message.trim().length === 0
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `resume.message 长度必须为 1–${RESUME_MESSAGE_MAX_CHARS} 字符且不能为空白。`,
        { reason: 'invalid_message' },
      );
    }
    normalizedMessage = input.message.trim();
  }
  if (normalizedMessage === undefined && input.messageScope !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '未提供 resume.message 时禁止传入 messageScope。',
      { reason: 'message_scope_requires_message' },
    );
  }
  if (input.next === 'publish' && (normalizedMessage !== undefined || input.messageScope !== undefined)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'next="publish" 仅用于公开广播既有盲审答卷，禁止传入 message 或 messageScope。',
      { reason: 'publish_forbids_message' },
    );
  }

  const intentStr = canonicalIntent({
    action: 'resume',
    caseId,
    ...(input.next !== undefined ? { next: input.next } : {}),
    ...(normalizedMessage !== undefined ? { message: normalizedMessage } : {}),
    ...(input.messageScope !== undefined ? { messageScope: input.messageScope } : {}),
    ...(input.historyScope !== undefined ? { historyScope: input.historyScope } : {}),
    ...(input.extraRuns !== undefined ? { extraRuns: input.extraRuns } : {}),
    ...(input.targetMembers !== undefined ? { targetMembers: [...input.targetMembers] } : {}),
  });
  // 历史兼容：W2 旧库未对 message 做 trim()，仅在无 messageScope 的原样重放时匹配旧未裁剪意图
  const legacyRawIntentStr =
    input.messageScope === undefined &&
    typeof input.message === 'string' &&
    normalizedMessage !== undefined &&
    input.message !== normalizedMessage
      ? canonicalIntent({
          action: 'resume',
          caseId,
          ...(input.next !== undefined ? { next: input.next } : {}),
          message: input.message,
          ...(input.extraRuns !== undefined ? { extraRuns: input.extraRuns } : {}),
          ...(input.targetMembers !== undefined ? { targetMembers: [...input.targetMembers] } : {}),
        })
      : undefined;

  return runImmediateTransaction(db, () => {
    // 1. 幂等重放先于 revision 校验（覆盖含 publish 在内的全部 resume 意图）
    const existing = db
      .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string } | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      const isLegacyUntrimmedReplay =
        legacyRawIntentStr !== undefined &&
        payload['messageScope'] === undefined &&
        payload['canonicalIntent'] === legacyRawIntentStr;
      if (
        payload['action'] !== 'resume' ||
        (payload['canonicalIntent'] !== intentStr && !isLegacyUntrimmedReplay)
      ) {
        throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但 resume 意图不一致。`, {
          reason: 'idempotency_mismatch',
        });
      }
      const r = parseJsonObject(existing.receipt_json);
      return {
        accepted: true,
        requestId,
        caseId: String(r['caseId'] ?? existing.case_id),
        action: 'resume',
        state: (r['state'] as CaseState) ?? 'running',
        revision: Number(r['revision'] ?? 1),
        segment: Number(r['segment'] ?? existing.segment),
        previousSegment: Number(r['previousSegment'] ?? Math.max(1, existing.segment - 1)),
        waitId: String(r['waitId'] ?? `${existing.case_id}.s${existing.segment}`),
        extraRuns: Number(r['extraRuns'] ?? 0),
        next: (r['next'] as ResumeNextAction) ?? 'continue',
        ...(typeof r['directivePostId'] === 'number' ? { directivePostId: r['directivePostId'] } : {}),
        ...(isResumeMessageScope(r['messageScope']) ? { messageScope: r['messageScope'] } : {}),
        ...(isResumeHistoryScope(r['historyScope']) ? { historyScope: r['historyScope'] } : {}),
        ...(typeof r['reason'] === 'string' && r['reason'].length > 0 ? { reason: r['reason'] } : {}),
        plan: r['plan'] as ResolvedResumePlan,
        ...(Array.isArray(r['runIds']) ? { runIds: r['runIds'] as string[] } : {}),
        ...(typeof r['broadcastPostId'] === 'number' ? { broadcastPostId: r['broadcastPostId'] } : {}),
        ...(r['incomplete'] === true ? { incomplete: true } : {}),
        ...(Array.isArray(r['missingMembers'])
          ? { missingMembers: r['missingMembers'] as string[] }
          : {}),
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
          id: string; template: CaseTemplate; brief: string; title: string; config_json: string;
          members_json: string; state: CaseState; reason: string | null; revision: number;
          segment: number; remaining_runs: number; return_holds_json: string;
          current_v: number; current_q: number;
        }
      | undefined;

    if (!caseRow) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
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

    const config = parseJsonObject(caseRow.config_json);
    const rawMembers = parseJsonArray<RawCaseMemberInput>(caseRow.members_json);
    // 历史 Case 缺 protocolVersion 严格保留 v0（绝不误升为 v1 破坏 v0 salon explicit 等语义）
    const protocolVersion =
      typeof config['protocolVersion'] === 'number' ? config['protocolVersion'] : 0;

    const plan = compileCasePlan(
      {
        template: caseRow.template,
        brief: caseRow.brief,
        title: caseRow.title,
        members: rawMembers,
        protocolVersion,
        retention: config['retention'] === 'standby' ? 'standby' : undefined,
        maxRuns: typeof config['maxRuns'] === 'number' ? config['maxRuns'] : undefined,
        maxReworks: typeof config['maxReworks'] === 'number' ? config['maxReworks'] : undefined,
        startMode: config['startMode'] as 'sequential' | 'blind_parallel' | undefined,
        independentReview: typeof config['independentReview'] === 'boolean' ? config['independentReview'] : undefined,
        peerMode: config['peerMode'] as 'inline' | 'end_turn' | undefined,
        salonEnd: config['salonEnd'] as 'unanimous' | 'explicit' | undefined,
        maxRounds: typeof config['maxRounds'] === 'number' ? config['maxRounds'] : undefined,
      },
      { strict: false },
    );

    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, caseId);
    const vis = buildBlindVisibilityContext(db, caseId, caseRow.state);
    const exitFact = loadLatestSegmentExitFact(db, caseId, caseRow.segment, caseRow.reason, caseRow.template, config);
    const lastDelivery = loadEffectiveDeliveryForCase(db, caseId, caseRow.current_v, vis);
    const validGatherForCurrentV = findValidReviewGatherForDelivery(db, caseId, lastDelivery?.postId ?? null);
    const lastFailedReviewMembers = loadLastFailedReviewMembers(db, caseId, lastDelivery?.postId ?? null, vis);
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

    // 0 孤儿崩溃于恢复间隙（当前 segment 尚无 Run）时，优先消费本段已确认 resume 计划构造 lastRunHint，绝不越段回溯上段写 Run
    const hasCurrentSegmentRuns = allRuns.some((r) => r.segment === caseRow.segment);
    const segmentConfirmedPlan = hasCurrentSegmentRuns
      ? null
      : loadSegmentConfirmedResumePlan(db, caseId, caseRow.segment);

    const lastRunHint = segmentConfirmedPlan
      ? {
          runId: segmentConfirmedPlan.sourceRunId ?? '',
          memberId: segmentConfirmedPlan.targetMembers[0] ?? plan.memberIds[0]!,
          access: (segmentConfirmedPlan.writesWorkspace ? 'write' : 'read') as 'read' | 'write',
          stage: segmentConfirmedPlan.stage,
          ...(segmentConfirmedPlan.cycle !== undefined ? { cycle: segmentConfirmedPlan.cycle } : {}),
          ...(segmentConfirmedPlan.round !== undefined ? { round: segmentConfirmedPlan.round } : {}),
        }
      : buildLastRunResumeHint(db, allRuns, exitFact);

    const fallbackStage: TurnStage =
      exitFact?.anchor.stage ??
      (caseRow.template === 'salon'
        ? (config['startMode'] === 'sequential' ? 'salon_turn' : 'salon_blind')
        : caseRow.template === 'consult'
          ? 'consult'
          : caseRow.template === 'review_loop'
            ? 'implement'
            : 'single');
    const holdInspection = inspectPendingReturnHolds(
      db,
      caseId,
      caseRow.return_holds_json,
      allRuns,
      fallbackStage,
    );
    const pendingReturnHold = holdInspection.consumableHold;
    const salonHint = buildSalonResumeHint(
      db,
      caseId,
      caseRow.current_q,
      plan,
      allRuns,
      exitFact,
      vis,
      pendingReturnHold,
    );

    // 非 publish 恢复先汇总确定可退还的过期未齐卷及多余旧 hold 额度计入可用预算，避免误拒合法恢复；
    // 若唯一候选 hold 未被计划消费，亦允许按退还该旧 hold 后的实际可用预算重新核算
    const currentHoldsMap = parseReturnHolds(caseRow.return_holds_json);
    let preRefundForPlan = 0;
    for (const id of holdInspection.expiredUncollectedAskPostIds) {
      preRefundForPlan += currentHoldsMap[String(id)] ?? 0;
    }
    for (const id of holdInspection.gatheredAskPostIds) {
      if (id !== pendingReturnHold?.askPostId) {
        preRefundForPlan += currentHoldsMap[String(id)] ?? 0;
      }
    }
    const selfOnlyContext =
      input.historyScope === 'self_only'
        ? loadSelfOnlyResumeContext(db, {
            caseId,
            currentQ: caseRow.current_q,
            plan,
            vis,
            targetMembers: input.targetMembers,
          })
        : null;

    const basePlanArgs = {
      plan,
      caseState: caseRow.state,
      currentV: caseRow.current_v,
      currentQ: caseRow.current_q,
      extraRuns: input.extraRuns,
      unresolvedRunIds,
      exitFact,
      blockingBlind: vis.blockingBlind,
      incompleteBlindSolicit,
      next: input.next,
      targetMembers: input.targetMembers,
      message: normalizedMessage,
      messageScope: input.messageScope,
      ...(input.historyScope !== undefined ? { historyScope: input.historyScope } : {}),
      ...(selfOnlyContext !== null ? { selfOnlyContext } : {}),
      lastDelivery,
      validGatherForCurrentV,
      lastFailedReviewMembers,
      lastRun: lastRunHint,
      salon: salonHint,
      nextReworkCycle: cycleStats.nextCycle,
      isBlindConsult:
        caseRow.template === 'consult' &&
        (solicitFlags.currentSolicitBlind ?? plan.independentReview),
      ...(solicitFlags.currentSolicitBlind !== undefined
        ? { currentSolicitBlind: solicitFlags.currentSolicitBlind }
        : {}),
      ...(solicitFlags.currentSolicitPublished !== undefined
        ? { currentSolicitPublished: solicitFlags.currentSolicitPublished }
        : {}),
    };

    let resolvedPlan: ResolvedResumePlan;
    try {
      resolvedPlan = resolveResumePlan({
        ...basePlanArgs,
        remainingRuns:
          input.next === 'publish'
            ? caseRow.remaining_runs
            : caseRow.remaining_runs + preRefundForPlan,
        pendingReturnHold,
      });
    } catch (err) {
      const isBudgetErr =
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'budget_exhausted';
      const unusedPrimaryHoldAmt =
        input.next !== 'publish' && pendingReturnHold
          ? (currentHoldsMap[String(pendingReturnHold.askPostId)] ?? 0)
          : 0;
      if (!isBudgetErr || unusedPrimaryHoldAmt <= 0) throw err;
      resolvedPlan = resolveResumePlan({
        ...basePlanArgs,
        remainingRuns: caseRow.remaining_runs + preRefundForPlan + unusedPrimaryHoldAmt,
        pendingReturnHold: null,
      });
    }

    // 2. publish 路径：委托唯一事务内执行器 publishBlindSolicitInTx（核查零活跃直接 Run 与至少 1 份有效回复，支持局部公开）
    if (resolvedPlan.kind === 'publish' && resolvedPlan.solicitPostId) {
      const targetQ = resolvedPlan.solicitPostId;
      const published = publishBlindSolicitInTx(db, {
        caseId,
        segment: caseRow.segment,
        revision: caseRow.revision,
        solicitPostId: targetQ,
        now,
      });
      const pubPlan: ResolvedResumePlan = {
        ...resolvedPlan,
        stage: published.stage,
        broadcastPostId: published.broadcastPostId,
      };

      const waitId = `${caseId}.s${caseRow.segment}`;
      const pubReceipt = {
        accepted: true as const,
        requestId,
        caseId,
        action: 'resume' as const,
        state: 'waiting' as const,
        revision: published.nextRevision,
        segment: caseRow.segment,
        previousSegment: caseRow.segment,
        waitId,
        extraRuns: 0,
        next: 'publish' as const,
        plan: pubPlan,
        broadcastPostId: published.broadcastPostId,
        ...(published.incomplete
          ? { incomplete: true, missingMembers: published.missingMembers }
          : {}),
        ...(normalizedReason ? { reason: normalizedReason } : {}),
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
          action: 'resume',
          canonicalIntent: intentStr,
          ...(normalizedReason ? { reason: normalizedReason } : {}),
          plan: pubPlan,
          exit: published.exitFact,
        }),
        JSON.stringify(pubReceipt),
        now,
      );
      return { ...pubReceipt, replayed: false };
    }

    // 3. 常规恢复：回收过期未齐卷及不再返航的已齐卷旧 hold（保留唯一被消费 hold 及仍有活跃子 Run 的 hold）、推进 segment+1 与 revision+1
    let nextHolds = parseReturnHolds(caseRow.return_holds_json);
    let refundedHolds = 0;
    for (const expiredAskId of holdInspection.expiredUncollectedAskPostIds) {
      const ref = refundReturnHold(nextHolds, expiredAskId);
      nextHolds = ref.nextHolds;
      refundedHolds += ref.refunded;
    }
    for (const gatheredAskId of holdInspection.gatheredAskPostIds) {
      if (gatheredAskId === resolvedPlan.consumeReturnHoldAskPostId) continue;
      const ref = refundReturnHold(nextHolds, gatheredAskId);
      nextHolds = ref.nextHolds;
      refundedHolds += ref.refunded;
    }

    const previousSegment = caseRow.segment;
    const nextSegment = previousSegment + 1;
    const nextRevision = caseRow.revision + 1;
    const nextRemaining = caseRow.remaining_runs + resolvedPlan.extraRuns + refundedHolds;
    const waitId = `${caseId}.s${nextSegment}`;

    db.prepare(
      `UPDATE cases
       SET state = 'running', reason = NULL, revision = ?, segment = ?, remaining_runs = ?, return_holds_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextRevision, nextSegment, nextRemaining, serializeReturnHolds(nextHolds), now, caseId);

    // 3a. 同事务先写入 control(resume) 帖确立唯一事实源并获取 directivePostId（任何后续预留失败整笔回滚，零孤立控制帖）
    const controlPayload = {
      action: 'resume' as const,
      canonicalIntent: intentStr,
      ...(normalizedMessage !== undefined
        ? {
            message: normalizedMessage,
            ...(resolvedPlan.messageScope !== undefined
              ? { messageScope: resolvedPlan.messageScope }
              : {}),
          }
        : {}),
      ...(normalizedReason ? { reason: normalizedReason } : {}),
      ...(resolvedPlan.historyScope !== undefined ? { historyScope: resolvedPlan.historyScope } : {}),
      plan: resolvedPlan,
    };
    const controlInsert = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, '{}', ?)`,
      )
      .run(caseId, nextSegment, requestId, JSON.stringify(controlPayload), now);
    const controlPostId = Number(controlInsert.lastInsertRowid);
    const directivePostId = normalizedMessage !== undefined ? controlPostId : undefined;

    // 3b. 同事务预留后继 Run（仅在 input 存 directivePostId；原 Q 补卷严禁抢占 trigger_post_id；锁冲突/预算不足整笔回滚）
    let reservedRunIds: readonly string[] | undefined;
    if (input.buildReserveInput) {
      const reserveInput = input.buildReserveInput({
        caseId,
        segment: nextSegment,
        plan: resolvedPlan,
        ...(directivePostId !== undefined ? { directivePostId } : {}),
      });
      if (reserveInput) {
        const reserved = reserveCaseRunsInCurrentTx(
          db,
          {
            id: caseRow.id,
            template: caseRow.template,
            state: 'running',
            revision: nextRevision,
            segment: nextSegment,
            remaining_runs: nextRemaining,
            return_holds_json: serializeReturnHolds(nextHolds),
            config_json: caseRow.config_json,
            members_json: caseRow.members_json,
            current_q: caseRow.current_q,
          },
          reserveInput,
          now,
        );
        reservedRunIds = reserved.reservedRunIds;
      }
    }

    // 3c. 回填控制帖权威 receipt_json
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      action: 'resume' as const,
      state: 'running' as const,
      revision: nextRevision,
      segment: nextSegment,
      previousSegment,
      waitId,
      extraRuns: resolvedPlan.extraRuns,
      next: resolvedPlan.next,
      plan: resolvedPlan,
      ...(directivePostId !== undefined ? { directivePostId } : {}),
      ...(resolvedPlan.messageScope !== undefined
        ? { messageScope: resolvedPlan.messageScope }
        : {}),
      ...(resolvedPlan.historyScope !== undefined
        ? { historyScope: resolvedPlan.historyScope }
        : {}),
      ...(normalizedReason ? { reason: normalizedReason } : {}),
      ...(reservedRunIds !== undefined ? { runIds: reservedRunIds } : {}),
    };

    db.prepare(`UPDATE posts SET receipt_json = ? WHERE id = ?`).run(
      JSON.stringify(receipt),
      controlPostId,
    );

    return { ...receipt, replayed: false };
  });
}
