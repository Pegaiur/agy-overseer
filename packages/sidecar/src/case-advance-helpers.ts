// packages/sidecar/src/case-advance-helpers.ts — 多代理协作推进公共原语（计划编译、完整报告动作解析与直连预留构造）

import {
  buildProtocolExitFact,
  compileCasePlan,
  compileRunTurnSpec,
  decideReworkSettlement,
  evaluateWriteDelivery,
  parseOvsrAction,
  parseV6RoomConfig,
  parseV6WorkerConfig,
  reconstructPlanFromV6Room,
  resolveRunResumeKind,
  sanitizeInteractionSummary,
  validateActionForStage,
  validateOvsrActionObject,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type DeliveryAssessment,
  type OvsrActionParseResult,
  type ParsedOvsrAction,
  type ProtocolTurnContext,
  type RawCaseMemberInput,
  type ReviewBasis,
  type RunAccess,
  type TerminalRunStatus,
  type TurnStage,
  type TurnVia,
} from '@ovsr/protocol';
import type {
  AdvancePlanOutcome,
  AdvanceRunReservationSpec,
  CaseDetailView,
  RunDetailView,
  StoreHandle,
} from '@ovsr/store';
import { prepareReservationSessionAndKeys } from './session-wiring.ts';
import { reconstructPlanFromV6Worker } from './worker-context.ts';

export interface TxPlanContext {
  readonly caseId: string;
  readonly segment: number;
  readonly currentV: number;
  readonly currentQ: number;
  readonly remainingRuns: number;
  readonly deliveryPostId: number | null;
  readonly replyPostId: number | null;
  readonly effectiveStatus: TerminalRunStatus;
}

export interface PendingHandoverPlan {
  readonly caseId: string;
  readonly segment: number;
  readonly fromRunId: string;
  readonly fromMemberId: string;
  readonly toMember: CompiledCaseMember;
  readonly nextStep: string;
  readonly refs?: readonly string[];
  readonly access: RunAccess;
  readonly purpose: string;
  readonly workspaceId: string | null;
  readonly stage: TurnStage;
  readonly cycle?: number;
  readonly round?: number;
  readonly originSolicitPostId?: number;
}

export interface MultiSettlementPlanContext {
  readonly store: StoreHandle;
  readonly caseDetail: CaseDetailView;
  readonly runDetail: RunDetailView;
  readonly plan: CompiledCasePlan;
  readonly parsedAction: OvsrActionParseResult;
  readonly reviewBasis: ReviewBasis | null;
  readonly deliveryAssessment?: DeliveryAssessment | null;
  readonly sameAsPreviousDelivery?: boolean;
  readonly effectiveStatus: TerminalRunStatus;
  readonly effectiveReason: string | null;
  readonly summary?: string;
  readonly preview?: string;
  readonly artifactPath: string | null;
  readonly worktreesDir?: string;
  readonly hasPendingHandover?: (caseId: string, excludeRunId: string) => boolean;
  readonly onPendingHandover: (handover: PendingHandoverPlan) => void;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function compilePlanFromCaseDetail(caseDetail: CaseDetailView): CompiledCasePlan {
  const cfg = caseDetail.config;
  if (parseV6RoomConfig(cfg['v6']) !== null) {
    return reconstructPlanFromV6Room({
      template: caseDetail.template,
      brief: caseDetail.brief,
      title: caseDetail.title,
      config: cfg,
      members: caseDetail.members,
    });
  }
  const v6Worker = parseV6WorkerConfig(cfg['v6']);
  if (v6Worker !== null) {
    return reconstructPlanFromV6Worker(caseDetail, v6Worker);
  }
  const protocolVersion = typeof cfg['protocolVersion'] === 'number' ? cfg['protocolVersion'] : 0;
  return compileCasePlan(
    {
      template: caseDetail.template,
      brief: caseDetail.brief,
      title: caseDetail.title,
      members: caseDetail.members as unknown as readonly RawCaseMemberInput[],
      protocolVersion,
      retention: cfg['retention'] === 'standby' ? 'standby' : undefined,
      maxRuns: typeof cfg['maxRuns'] === 'number' ? cfg['maxRuns'] : undefined,
      maxReworks: typeof cfg['maxReworks'] === 'number' ? cfg['maxReworks'] : undefined,
      startMode: cfg['startMode'] as 'sequential' | 'blind_parallel' | undefined,
      independentReview:
        typeof cfg['independentReview'] === 'boolean' ? cfg['independentReview'] : undefined,
      peerMode: cfg['peerMode'] as 'inline' | 'end_turn' | undefined,
      salonEnd: cfg['salonEnd'] as 'unanimous' | 'explicit' | undefined,
      maxRounds: typeof cfg['maxRounds'] === 'number' ? cfg['maxRounds'] : undefined,
      scope: Array.isArray(cfg['scope']) ? (cfg['scope'] as string[]) : undefined,
      entryPaths: Array.isArray(cfg['entryPaths']) ? (cfg['entryPaths'] as string[]) : undefined,
      imagePaths: Array.isArray(cfg['imagePaths']) ? (cfg['imagePaths'] as string[]) : undefined,
    },
    { strict: false },
  );
}

function buildFallbackActionObj(fallback: ParsedOvsrAction): Record<string, unknown> {
  return {
    action: fallback.action,
    ...(fallback.outcome ? { outcome: fallback.outcome } : {}),
    ...(fallback.action === 'ask_human' ? { question: '需要人工裁决。' } : {}),
  };
}

/**
 * 基于完整报告（绝非 preview）解析 ovsr-action；
 * 完整报告不可确认（artifactWriteFailed、reportComplete===false 或缺失文本且无显式结构化动作）时判 action_parse_incomplete。
 */
export function parseFullReportOvsrAction(params: {
  readonly rawReport: string | undefined;
  readonly artifactWriteFailed: boolean;
  readonly reportComplete?: boolean;
  readonly fallbackOutcomeAction?: ParsedOvsrAction | null;
  readonly turnContext: ProtocolTurnContext;
}): OvsrActionParseResult {
  const { rawReport, artifactWriteFailed, reportComplete, fallbackOutcomeAction, turnContext } = params;
  if (artifactWriteFailed) {
    return {
      ok: false,
      implicit: false,
      errorCode: 'action_parse_incomplete',
      errorReason: 'action_parse_incomplete',
      errorMessage: '完整报告写入失败，无法确认末尾 ovsr-action。',
    };
  }
  if (reportComplete === false) {
    return {
      ok: false,
      implicit: false,
      errorCode: 'action_parse_incomplete',
      errorReason: 'action_parse_incomplete',
      errorMessage: '运行未确认完整终结（endTurnReceived=false），禁止基于可能截断的报告裁决。',
    };
  }
  if (typeof rawReport === 'string') {
    const parsed = parseOvsrAction(rawReport, { completeConfirmed: true, turnContext });
    if (parsed.ok && parsed.implicit && fallbackOutcomeAction && fallbackOutcomeAction.action) {
      return validateActionForStage(
        validateOvsrActionObject(buildFallbackActionObj(fallbackOutcomeAction)),
        turnContext,
      );
    }
    return parsed;
  }
  if (fallbackOutcomeAction && fallbackOutcomeAction.action) {
    return validateActionForStage(
      validateOvsrActionObject(buildFallbackActionObj(fallbackOutcomeAction)),
      turnContext,
    );
  }
  return {
    ok: false,
    implicit: false,
    errorCode: 'action_parse_incomplete',
    errorReason: 'action_parse_incomplete',
    errorMessage: '完整报告缺失，禁止从预览推断 ovsr-action。',
  };
}

export function extractRunTurnContext(
  runDetail: RunDetailView,
  template: CaseDetailView['template'],
): ProtocolTurnContext {
  const tc = asObj(runDetail.input['turnContext']);
  const stage: TurnStage =
    typeof tc['stage'] === 'string'
      ? (tc['stage'] as TurnStage)
      : template === 'consult'
        ? 'consult'
        : template === 'review_loop'
          ? runDetail.purpose === 'review'
            ? 'review'
            : runDetail.purpose === 'rework'
              ? 'rework'
              : 'implement'
          : template === 'salon'
            ? 'salon_turn'
            : 'single';
  return {
    stage,
    ...(typeof tc['via'] === 'string' ? { via: tc['via'] as TurnVia } : {}),
    ...(typeof tc['originRunId'] === 'string' ? { originRunId: tc['originRunId'] } : {}),
    ...(typeof tc['deliveryPostId'] === 'number' ? { deliveryPostId: tc['deliveryPostId'] } : {}),
    ...(typeof tc['solicitPostId'] === 'number' ? { solicitPostId: tc['solicitPostId'] } : {}),
    ...(typeof tc['broadcastPostId'] === 'number' ? { broadcastPostId: tc['broadcastPostId'] } : {}),
    ...(typeof tc['cycle'] === 'number' ? { cycle: tc['cycle'] } : {}),
    ...(typeof tc['round'] === 'number' ? { round: tc['round'] } : {}),
  };
}

export function buildReplyPayload(
  ctx: MultiSettlementPlanContext,
  turnContext: ProtocolTurnContext,
): Record<string, unknown> {
  const p = ctx.parsedAction;
  const explicitComplete = p.ok && !p.implicit && p.action?.action === 'complete';
  return {
    stage: turnContext.stage,
    ...(turnContext.via ? { via: turnContext.via } : {}),
    ...(turnContext.cycle !== undefined ? { cycle: turnContext.cycle } : {}),
    ...(turnContext.round !== undefined ? { round: turnContext.round } : {}),
    status: ctx.effectiveStatus,
    ...(ctx.effectiveReason ? { reason: ctx.effectiveReason } : {}),
    ...(ctx.summary !== undefined ? { summary: ctx.summary } : {}),
    ...(ctx.preview !== undefined ? { preview: ctx.preview } : {}),
    ...(ctx.artifactPath !== null ? { artifactPath: ctx.artifactPath, reportPath: ctx.artifactPath } : {}),
    parsedAction: p,
    explicitComplete,
    ...(p.ok ? {} : { actionError: p.errorCode ?? 'invalid_action' }),
  };
}

function isDepth0(tc: ProtocolTurnContext): boolean {
  return tc.via !== 'ask_reply' && tc.via !== 'handover';
}

export function isCurrentTurnBlind(stage: TurnStage, independentReview: boolean): boolean {
  return compileRunTurnSpec({
    template: stage === 'review' ? 'review_loop' : stage === 'salon_blind' ? 'salon' : 'consult',
    memberId: '_',
    rawStage: stage,
    solicitIndependentReview: independentReview,
  }).blindIsolated;
}

export function isInlinePeerChildRun(store: StoreHandle, runId: string): boolean {
  const rd = store.queryRunDetail(runId, 'internal_gather');
  return rd?.input['inlinePeerAsk'] === true;
}

export function validatePeerActionEligibility(params: {
  readonly ctx: MultiSettlementPlanContext;
  readonly tc: ProtocolTurnContext;
  readonly isBlindTurn: boolean;
  readonly action: 'ask_peer' | 'handover';
  readonly targets: readonly string[];
}): { readonly ok: true } | { readonly ok: false; readonly reason: 'blind_review_pending' | 'invalid_action'; readonly message: string } {
  const { ctx, tc, isBlindTurn, action, targets } = params;
  if (isBlindTurn) {
    return { ok: false, reason: 'invalid_action', message: '盲审回合禁止发起 ask_peer 或 handover。' };
  }
  if (!isDepth0(tc)) {
    return { ok: false, reason: 'invalid_action', message: '深度 1 回合禁止继续发起 ask_peer 或 handover。' };
  }
  const vis = ctx.store.getBlindVisibilityContext(ctx.caseDetail.caseId);
  if (vis.blockingBlind.blocked) {
    return { ok: false, reason: 'blind_review_pending', message: '存在阻断盲审，禁止发起临时直连。' };
  }
  const member = ctx.plan.members.find((m) => m.id === ctx.runDetail.memberId);
  if (!member) {
    return { ok: false, reason: 'invalid_action', message: '找不到当前成员定义。' };
  }
  const turnSpec = compileRunTurnSpec({
    plan: ctx.plan,
    member,
    memberId: member.id,
    access: ctx.runDetail.access,
    turnContext: tc,
    resumeKind: resolveRunResumeKind(ctx.runDetail.input),
    solicitIndependentReview: isBlindTurn,
    runIndependentBlind: isBlindTurn,
    ...(ctx.runDetail.input['historyScope'] === 'self_only'
      ? { historyScope: 'self_only' as const }
      : {}),
  });
  if (action === 'ask_peer') {
    const allowed = new Set(turnSpec.allowedActions.allowedAskTargets);
    if (targets.length === 0 || targets.some((t) => !allowed.has(t))) {
      return { ok: false, reason: 'invalid_action', message: 'ask_peer 目标不在 canAsk 白名单内。' };
    }
    return { ok: true };
  }
  const targetId = targets[0];
  const toMember = targetId ? ctx.plan.members.find((m) => m.id === targetId) : undefined;
  if (!targetId || !toMember || !turnSpec.allowedActions.allowedHandoverTargets.includes(targetId)) {
    return { ok: false, reason: 'invalid_action', message: 'handover 目标不在 canHandover 白名单或无写交接资格。' };
  }
  return { ok: true };
}

export function resolveReadOnlyBatchTriggerPostId(runDetail: RunDetailView): number | null {
  const raw = runDetail.input['originTriggerPostId'];
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return raw;
  }
  return runDetail.triggerPostId;
}

export function buildAskPeerReservation(params: {
  readonly ctx: MultiSettlementPlanContext;
  readonly tc: ProtocolTurnContext;
  readonly targets: readonly string[];
  readonly question: string;
  readonly refs?: readonly string[];
  readonly originSolicitPostId?: number;
  readonly originTriggerPostId?: number;
}): AdvancePlanOutcome {
  const { ctx, tc, targets, question, refs, originSolicitPostId, originTriggerPostId } = params;
  const member = ctx.plan.members.find((m) => m.id === ctx.runDetail.memberId);
  const vis = ctx.store.getBlindVisibilityContext(ctx.caseDetail.caseId);

  if (!isDepth0(tc)) {
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'invalid_action',
          anchor: {
            stage: tc.stage,
            ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
            sourceRunId: ctx.runDetail.runId,
          },
        }),
      },
    };
  }
  if (vis.blockingBlind.blocked) {
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'blind_review_pending',
          anchor: {
            stage: tc.stage,
            ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
            sourceRunId: ctx.runDetail.runId,
          },
        }),
      },
    };
  }

  const turnSpec = member
    ? compileRunTurnSpec({
        plan: ctx.plan,
        member,
        memberId: member.id,
        access: ctx.runDetail.access,
        turnContext: tc,
        resumeKind: resolveRunResumeKind(ctx.runDetail.input),
        ...(typeof ctx.runDetail.input['independentBlind'] === 'boolean'
          ? { runIndependentBlind: ctx.runDetail.input['independentBlind'] as boolean }
          : {}),
        ...(ctx.runDetail.input['historyScope'] === 'self_only'
          ? { historyScope: 'self_only' as const }
          : {}),
      })
    : null;
  const allowed = new Set(turnSpec?.allowedActions.allowedAskTargets ?? []);
  if (!member || targets.some((t) => !allowed.has(t))) {
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'invalid_action',
          anchor: {
            stage: tc.stage,
            ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
            sourceRunId: ctx.runDetail.runId,
          },
        }),
      },
    };
  }

  const v6Room = parseV6RoomConfig(ctx.caseDetail.config['v6']);
  const memberById = new Map(ctx.plan.members.map((m) => [m.id, m]));
  const runs: AdvanceRunReservationSpec[] = targets.map((targetId) => {
    const targetMember = memberById.get(targetId)!;
    const childTc: ProtocolTurnContext = {
      stage: tc.stage,
      via: 'ask_reply',
      originRunId: ctx.runDetail.runId,
      ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
      ...(tc.round !== undefined ? { round: tc.round } : {}),
      ...(originSolicitPostId ? { solicitPostId: originSolicitPostId } : {}),
    };
    const prep = prepareReservationSessionAndKeys({
      store: ctx.store,
      caseDetail: ctx.caseDetail,
      plan: ctx.plan,
      member: targetMember,
      access: 'read',
      purpose: 'consult',
      turnContext: childTc,
      independentBlind: false,
      worktreesDir: ctx.worktreesDir,
      baseInputPayload: {
        question,
        ...(refs && refs.length > 0 ? { refs: [...refs] } : {}),
        originMemberId: ctx.runDetail.memberId,
        originAccess: ctx.runDetail.access,
        independentBlind: false,
        ...(v6Room ? { rosterRevision: v6Room.rosterRevision } : {}),
      },
    });
    return {
      runId: prep.runId,
      memberId: targetMember.id,
      adapter: targetMember.adapter,
      purpose: 'consult',
      access: 'read',
      workspaceId: ctx.runDetail.workspaceId,
      workerInstanceId: prep.workerInstanceId,
      sessionKey: prep.sessionKey,
      pendingThreadId: prep.pendingThreadId,
      memoryKey: prep.memoryKey,
      inputPayload: prep.inputPayload,
      initialBinding: prep.initialBinding,
      turnContext: childTc,
    };
  });

  const inheritedDeliveryPostId =
    tc.deliveryPostId ??
    (typeof ctx.runDetail.input['deliveryPostId'] === 'number'
      ? (ctx.runDetail.input['deliveryPostId'] as number)
      : undefined);
  const inheritedBroadcastPostId =
    tc.broadcastPostId ??
    (typeof ctx.runDetail.input['broadcastPostId'] === 'number'
      ? (ctx.runDetail.input['broadcastPostId'] as number)
      : undefined);

  return {
    reserve: {
      kind: 'ask_peer',
      stage: tc.stage,
      ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
      triggerPost: {
        kind: 'question',
        fromMember: ctx.runDetail.memberId,
        toMembers: targets,
        refPostId: originSolicitPostId ?? null,
        sourceRunId: ctx.runDetail.runId,
        payload: {
          kind: 'ask',
          question,
          ...(refs && refs.length > 0 ? { refs: [...refs] } : {}),
          stage: tc.stage,
          ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
          ...(tc.round !== undefined ? { round: tc.round } : {}),
          originAccess: ctx.runDetail.access,
          originPurpose: ctx.runDetail.purpose,
          originWorkspaceId: ctx.runDetail.workspaceId,
          ...(inheritedDeliveryPostId ? { deliveryPostId: inheritedDeliveryPostId } : {}),
          ...(inheritedBroadcastPostId ? { broadcastPostId: inheritedBroadcastPostId } : {}),
          ...(originSolicitPostId ? { originSolicitPostId } : {}),
          ...(originTriggerPostId ? { originTriggerPostId } : {}),
        },
      },
      runs,
    },
  };
}

export function buildHandoverOutcome(params: {
  readonly ctx: MultiSettlementPlanContext;
  readonly tc: ProtocolTurnContext;
  readonly toMemberId: string;
  readonly nextStep: string;
  readonly refs?: readonly string[];
  readonly originSolicitPostId?: number;
}): AdvancePlanOutcome {
  const { ctx, tc, toMemberId, nextStep, refs, originSolicitPostId } = params;
  const member = ctx.plan.members.find((m) => m.id === ctx.runDetail.memberId);
  const toMember = ctx.plan.members.find((m) => m.id === toMemberId);
  const vis = ctx.store.getBlindVisibilityContext(ctx.caseDetail.caseId);
  const turnSpec = member
    ? compileRunTurnSpec({
        plan: ctx.plan,
        member,
        memberId: member.id,
        access: ctx.runDetail.access,
        turnContext: tc,
        resumeKind: resolveRunResumeKind(ctx.runDetail.input),
        runIndependentBlind: false,
        ...(ctx.runDetail.input['historyScope'] === 'self_only'
          ? { historyScope: 'self_only' as const }
          : {}),
      })
    : null;

  if (
    !isDepth0(tc) ||
    vis.blockingBlind.blocked ||
    !member ||
    !toMember ||
    !turnSpec ||
    !turnSpec.allowedActions.allowedHandoverTargets.includes(toMemberId)
  ) {
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: vis.blockingBlind.blocked ? 'blind_review_pending' : 'invalid_action',
          anchor: {
            stage: tc.stage,
            ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
            sourceRunId: ctx.runDetail.runId,
          },
        }),
      },
    };
  }

  ctx.onPendingHandover({
    caseId: ctx.caseDetail.caseId,
    segment: ctx.caseDetail.segment,
    fromRunId: ctx.runDetail.runId,
    fromMemberId: ctx.runDetail.memberId,
    toMember,
    nextStep,
    refs,
    access: ctx.runDetail.access,
    purpose: ctx.runDetail.purpose,
    workspaceId: ctx.runDetail.workspaceId,
    stage: tc.stage,
    cycle: tc.cycle,
    round: tc.round,
    originSolicitPostId,
  });

  return { isIntermediatePeerAction: true };
}

export function buildReviewSolicitReservation(params: {
  readonly ctx?: MultiSettlementPlanContext;
  readonly plan: CompiledCasePlan;
  readonly deliveryPostId: number;
  readonly cycle: number;
  readonly workspaceId: string | null;
}): AdvancePlanOutcome {
  const { ctx, plan, deliveryPostId, cycle, workspaceId } = params;
  const memberById = new Map(plan.members.map((m) => [m.id, m]));
  const solicitPayload = {
    kind: 'solicit',
    stage: 'review',
    independentReview: true,
    deliveryPostId,
    cycle,
  };
  const v6Room = ctx ? parseV6RoomConfig(ctx.caseDetail.config['v6']) : null;
  const runs: AdvanceRunReservationSpec[] = plan.reviewers.map((revId) => {
    const m = memberById.get(revId)!;
    const revTc: ProtocolTurnContext = { stage: 'review', deliveryPostId, cycle };
    if (ctx) {
      const prep = prepareReservationSessionAndKeys({
        store: ctx.store,
        caseDetail: ctx.caseDetail,
        plan,
        member: m,
        access: 'read',
        purpose: 'review',
        turnContext: revTc,
        independentBlind: true,
        worktreesDir: ctx.worktreesDir,
        triggerPostPayload: solicitPayload,
        baseInputPayload: {
          brief: plan.brief,
          ...(v6Room ? { rosterRevision: v6Room.rosterRevision } : {}),
        },
      });
      return {
        runId: prep.runId,
        memberId: m.id,
        adapter: m.adapter,
        purpose: 'review',
        access: 'read',
        workspaceId,
        workerInstanceId: prep.workerInstanceId,
        sessionKey: prep.sessionKey,
        pendingThreadId: prep.pendingThreadId,
        memoryKey: prep.memoryKey,
        inputPayload: prep.inputPayload,
        initialBinding: prep.initialBinding,
        turnContext: revTc,
      };
    }
    return {
      memberId: m.id,
      adapter: m.adapter,
      purpose: 'review',
      access: 'read',
      workspaceId,
      workerInstanceId: m.workerInstanceId ?? null,
      sessionKey: m.sessionKey,
      memoryKey: m.memoryKey,
      inputPayload: { brief: plan.brief },
      turnContext: revTc,
    };
  });

  return {
    reserve: {
      kind: 'solicit',
      stage: 'review',
      cycle,
      deliveryPostId,
      setCurrentQ: true,
      independentReview: true,
      triggerPost: {
        kind: 'question',
        toMembers: [...plan.reviewers],
        payload: solicitPayload,
      },
      runs,
    },
  };
}

/** 构造单成员持续推进预留（rework / salon_turn），统一经共享会话与 Hermes 记忆键规划。 */
export function buildPlannedAdvanceRunSpec(params: {
  readonly ctx: MultiSettlementPlanContext;
  readonly member: CompiledCaseMember;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly workspaceId: string | null;
  readonly turnContext: ProtocolTurnContext;
  readonly publishingSolicitPostId?: number;
  readonly publishingSelectedRunIds?: ReadonlySet<string>;
}): AdvanceRunReservationSpec {
  const v6Room = parseV6RoomConfig(params.ctx.caseDetail.config['v6']);
  const prep = prepareReservationSessionAndKeys({
    store: params.ctx.store,
    caseDetail: params.ctx.caseDetail,
    plan: params.ctx.plan,
    member: params.member,
    access: params.access,
    purpose: params.purpose,
    turnContext: params.turnContext,
    independentBlind: false,
    worktreesDir: params.ctx.worktreesDir,
    publishingSolicitPostId: params.publishingSolicitPostId,
    publishingSelectedRunIds: params.publishingSelectedRunIds,
    baseInputPayload: {
      brief: params.ctx.plan.brief,
      ...(v6Room ? { rosterRevision: v6Room.rosterRevision } : {}),
    },
  });
  return {
    runId: prep.runId,
    memberId: params.member.id,
    adapter: params.member.adapter,
    purpose: params.purpose,
    access: params.access,
    workspaceId: params.workspaceId,
    workerInstanceId: prep.workerInstanceId,
    sessionKey: prep.sessionKey,
    pendingThreadId: prep.pendingThreadId,
    memoryKey: prep.memoryKey,
    inputPayload: prep.inputPayload,
    initialBinding: prep.initialBinding,
    turnContext: params.turnContext,
  };
}

/**
 * 统一计算多成员/恢复写轮的 DeliveryAssessment：
 * - rework 阶段复用 decideReworkSettlement 权威裁决（rework_no_change/rework_disputed/rework_outcome_missing/review_unverified 等），
 *   确保 runs.result_json.deliveryAssessment、交付帖 effective 与 UI 展示严格单源一致；
 * - 其余写轮交由 evaluateWriteDelivery 核验隔离零变更与 direct 写类拒收。
 */
export function assessMultiRunDelivery(params: {
  readonly runDetail: RunDetailView;
  readonly tc: ProtocolTurnContext;
  readonly effectiveStatus: TerminalRunStatus;
  readonly effectiveReason: string | null;
  readonly reviewBasis: ReviewBasis | null;
  readonly sameAsPreviousDelivery: boolean;
  readonly parsedAction: OvsrActionParseResult;
  readonly interactionRaw: unknown;
  readonly hasReport: boolean;
  readonly stoppedDuringSettlement: boolean;
  readonly isPreStartBlocked: boolean;
  readonly isCancelledBeforeSend: boolean;
}): DeliveryAssessment | undefined {
  if (params.runDetail.access !== 'write' || params.isPreStartBlocked || params.isCancelledBeforeSend) {
    return undefined;
  }
  const isRework = params.tc.stage === 'rework';
  let reworkWaitReason: string | null = null;
  if (isRework && params.effectiveStatus === 'completed') {
    const decision = decideReworkSettlement({
      runId: params.runDetail.runId,
      memberId: params.runDetail.memberId,
      runStatus: params.effectiveStatus,
      runReason: params.effectiveReason,
      parsedAction: params.parsedAction,
      reviewBasis: params.reviewBasis,
      sameAsPreviousDelivery: params.sameAsPreviousDelivery,
      cycle: params.tc.cycle ?? 1,
      broadcastPostId: params.tc.broadcastPostId,
    });
    if (decision.kind === 'wait') {
      reworkWaitReason = decision.exitFact.reason;
    }
  }
  const assessment = evaluateWriteDelivery({
    access: params.runDetail.access,
    runStatus: params.effectiveStatus,
    runReason: params.effectiveReason,
    reviewBasis: params.reviewBasis,
    interaction: sanitizeInteractionSummary(params.interactionRaw) ?? null,
    hasReport: params.hasReport,
    parsedAction: params.parsedAction,
    stoppedDuringSettlement: params.stoppedDuringSettlement,
    isRework,
    reworkWaitReason,
  });
  // 多成员/恢复路径（writes-advance.ts）遇结算期停止一律不推进 current_v 且交付帖落 effective: false，
  // 同步将原本有效的评估收敛为 stopped_during_settlement，消除 Run 概览绿灯误报（不覆盖已有更具体失因）
  if (params.stoppedDuringSettlement && assessment.effective) {
    return {
      ...assessment,
      effective: false,
      reason: 'stopped_during_settlement',
    };
  }
  return assessment;
}
