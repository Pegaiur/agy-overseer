// packages/sidecar/src/case-advance-helpers.ts — 多代理协作推进公共原语（计划编译、完整报告动作解析与直连预留构造）

import {
  buildProtocolExitFact,
  compileCasePlan,
  parseOvsrAction,
  validateActionForStage,
  validateOvsrActionObject,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type OvsrActionParseResult,
  type ParsedOvsrAction,
  type ProtocolTurnContext,
  type RawCaseMemberInput,
  type ReviewBasis,
  type RunAccess,
  type SalonRoundReplyRecord,
  type TerminalRunStatus,
  type TurnStage,
  type TurnVia,
} from '@ovsr/protocol';
import type {
  AdvancePlanOutcome,
  AdvanceRunReservationSpec,
  CaseDetailView,
  PostView,
  RunDetailView,
  StoreHandle,
} from '@ovsr/store';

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
  readonly sameAsPreviousDelivery?: boolean;
  readonly effectiveStatus: TerminalRunStatus;
  readonly effectiveReason: string | null;
  readonly summary?: string;
  readonly preview?: string;
  readonly artifactPath: string | null;
  readonly onPendingHandover: (handover: PendingHandoverPlan) => void;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function compilePlanFromCaseDetail(caseDetail: CaseDetailView): CompiledCasePlan {
  const cfg = caseDetail.config;
  const protocolVersion = typeof cfg['protocolVersion'] === 'number' ? cfg['protocolVersion'] : 0;
  return compileCasePlan(
    {
      template: caseDetail.template,
      brief: caseDetail.brief,
      title: caseDetail.title,
      members: caseDetail.members as unknown as readonly RawCaseMemberInput[],
      protocolVersion,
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
  return stage === 'review' || stage === 'salon_blind' || (stage === 'consult' && independentReview);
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
  if (action === 'ask_peer') {
    const allowed = new Set(member.canAsk);
    if (targets.length === 0 || targets.some((t) => !allowed.has(t))) {
      return { ok: false, reason: 'invalid_action', message: 'ask_peer 目标不在 canAsk 白名单内。' };
    }
    return { ok: true };
  }
  const targetId = targets[0];
  const toMember = targetId ? ctx.plan.members.find((m) => m.id === targetId) : undefined;
  const canWriteTransfer =
    ctx.runDetail.access === 'write'
      ? ctx.plan.template !== 'review_loop' || (targetId !== undefined && ctx.plan.producers.includes(targetId))
      : true;
  if (!targetId || !toMember || !member.canHandover.includes(targetId) || !canWriteTransfer) {
    return { ok: false, reason: 'invalid_action', message: 'handover 目标不在 canHandover 白名单或无写交接资格。' };
  }
  return { ok: true };
}

export function buildAskPeerReservation(params: {
  readonly ctx: MultiSettlementPlanContext;
  readonly tc: ProtocolTurnContext;
  readonly targets: readonly string[];
  readonly question: string;
  readonly refs?: readonly string[];
  readonly originSolicitPostId?: number;
}): AdvancePlanOutcome {
  const { ctx, tc, targets, question, refs, originSolicitPostId } = params;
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

  const allowed = new Set(member?.canAsk ?? []);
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

  const memberById = new Map(ctx.plan.members.map((m) => [m.id, m]));
  const runs: AdvanceRunReservationSpec[] = targets.map((targetId) => {
    const targetMember = memberById.get(targetId)!;
    return {
      memberId: targetMember.id,
      adapter: targetMember.adapter,
      purpose: 'consult',
      access: 'read',
      workspaceId: ctx.runDetail.workspaceId,
      sessionKey: targetMember.sessionKey,
      memoryKey: targetMember.memoryKey,
      inputPayload: {
        question,
        ...(refs && refs.length > 0 ? { refs: [...refs] } : {}),
        originMemberId: ctx.runDetail.memberId,
        originAccess: ctx.runDetail.access,
      },
      turnContext: {
        stage: tc.stage,
        via: 'ask_reply',
        originRunId: ctx.runDetail.runId,
        ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
        ...(tc.round !== undefined ? { round: tc.round } : {}),
        ...(originSolicitPostId ? { solicitPostId: originSolicitPostId } : {}),
      },
    };
  });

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
          ...(tc.deliveryPostId ? { deliveryPostId: tc.deliveryPostId } : {}),
          ...(tc.broadcastPostId ? { broadcastPostId: tc.broadcastPostId } : {}),
          ...(originSolicitPostId ? { originSolicitPostId } : {}),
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

  const canWriteTransfer =
    ctx.runDetail.access === 'write'
      ? ctx.plan.template !== 'review_loop' || ctx.plan.producers.includes(toMemberId)
      : true;

  if (
    !isDepth0(tc) ||
    vis.blockingBlind.blocked ||
    !member ||
    !toMember ||
    !member.canHandover.includes(toMemberId) ||
    !canWriteTransfer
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
  readonly plan: CompiledCasePlan;
  readonly deliveryPostId: number;
  readonly cycle: number;
  readonly workspaceId: string | null;
}): AdvancePlanOutcome {
  const { plan, deliveryPostId, cycle, workspaceId } = params;
  const memberById = new Map(plan.members.map((m) => [m.id, m]));
  const runs: AdvanceRunReservationSpec[] = plan.reviewers.map((revId) => {
    const m = memberById.get(revId)!;
    return {
      memberId: m.id,
      adapter: m.adapter,
      purpose: 'review',
      access: 'read',
      workspaceId,
      sessionKey: m.sessionKey,
      memoryKey: m.memoryKey,
      inputPayload: { brief: plan.brief },
      turnContext: { stage: 'review', deliveryPostId, cycle },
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
        payload: {
          kind: 'solicit',
          stage: 'review',
          independentReview: true,
          deliveryPostId,
          cycle,
        },
      },
      runs,
    },
  };
}

export function parseReplyPostAction(post: PostView): OvsrActionParseResult {
  const pa = post.payload['parsedAction'];
  if (pa && typeof pa === 'object' && 'ok' in (pa as Record<string, unknown>)) {
    return pa as OvsrActionParseResult;
  }
  return { ok: true, implicit: true, action: { action: 'complete' } };
}

export function extractSalonHistory(posts: readonly PostView[]): SalonRoundReplyRecord[] {
  const history: SalonRoundReplyRecord[] = [];
  for (const p of posts) {
    if (p.kind !== 'reply' || !p.fromMember) continue;
    if (p.payload['stage'] !== 'salon_turn') continue;
    const round = typeof p.payload['round'] === 'number' ? p.payload['round'] : 1;
    const via = typeof p.payload['via'] === 'string' ? (p.payload['via'] as TurnVia) : undefined;
    const explicitComplete = p.payload['explicitComplete'] === true;
    history.push({
      memberId: p.fromMember,
      stage: 'salon_turn',
      ...(via ? { via } : {}),
      round,
      explicitComplete,
    });
  }
  return history;
}
