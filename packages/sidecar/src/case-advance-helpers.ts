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
  type PeerActionFailureSample,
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
import { prepareReservationSessionAndKeys } from './session-wiring.ts';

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
      independentBlind: true,
      worktreesDir: ctx.worktreesDir,
      baseInputPayload: {
        question,
        ...(refs && refs.length > 0 ? { refs: [...refs] } : {}),
        originMemberId: ctx.runDetail.memberId,
        originAccess: ctx.runDetail.access,
      },
    });
    return {
      runId: prep.runId,
      memberId: targetMember.id,
      adapter: targetMember.adapter,
      purpose: 'consult',
      access: 'read',
      workspaceId: ctx.runDetail.workspaceId,
      sessionKey: prep.sessionKey,
      pendingThreadId: prep.pendingThreadId,
      memoryKey: prep.memoryKey,
      inputPayload: prep.inputPayload,
      initialBinding: prep.initialBinding,
      turnContext: childTc,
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
        baseInputPayload: { brief: plan.brief },
      });
      return {
        runId: prep.runId,
        memberId: m.id,
        adapter: m.adapter,
        purpose: 'review',
        access: 'read',
        workspaceId,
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
}): AdvanceRunReservationSpec {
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
    baseInputPayload: { brief: params.ctx.plan.brief },
  });
  return {
    runId: prep.runId,
    memberId: params.member.id,
    adapter: params.member.adapter,
    purpose: params.purpose,
    access: params.access,
    workspaceId: params.workspaceId,
    sessionKey: prep.sessionKey,
    pendingThreadId: prep.pendingThreadId,
    memoryKey: prep.memoryKey,
    inputPayload: prep.inputPayload,
    initialBinding: prep.initialBinding,
    turnContext: params.turnContext,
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
    // 跳过 ask_human 暂停回复，避免人类答复恢复后把同轮已投出的显式 complete 票清零
    const parsed = parseReplyPostAction(p);
    if (parsed.ok && parsed.action?.action === 'ask_human') continue;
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

/** 按当前段/征询帖过滤延迟记录的直连失败条目（保留 askerMemberIds/questionPostIds/sourceRunId 完整锚点）。 */
export function filterScopedPeerFailures(
  raw: unknown,
  segment: number,
  solicitPostId: number,
): readonly PeerActionFailureSample[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PeerActionFailureSample[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push(item);
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const reason = typeof obj['reason'] === 'string' ? obj['reason'] : null;
      const seg = typeof obj['segment'] === 'number' ? obj['segment'] : null;
      const qId = typeof obj['solicitPostId'] === 'number' ? obj['solicitPostId'] : null;
      if (reason && (seg === segment || (qId !== null && qId === solicitPostId))) {
        const askers = Array.isArray(obj['askerMemberIds'])
          ? (obj['askerMemberIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
          : undefined;
        const qIds = Array.isArray(obj['questionPostIds'])
          ? (obj['questionPostIds'] as unknown[]).filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 1)
          : undefined;
        const srcRunId = typeof obj['sourceRunId'] === 'string' && obj['sourceRunId'].length > 0 ? obj['sourceRunId'] : undefined;
        out.push({
          reason,
          ...(askers && askers.length > 0 ? { askerMemberIds: askers } : {}),
          ...(qIds && qIds.length > 0 ? { questionPostIds: qIds } : {}),
          ...(srcRunId ? { sourceRunId: srcRunId } : {}),
        });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

/** 回溯当前公开轮之前最后一位参与席索引（同时覆盖普通 reply 与 handover 交棒帖），确保顾问席发言不把轮转重置回 participants[0]。 */
export function extractLastSalonSeatIndex(
  posts: readonly PostView[],
  participants: readonly string[],
): number | undefined {
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!;
    if (!p.fromMember) continue;
    const isSalonReply =
      p.kind === 'reply' && p.payload['stage'] === 'salon_turn' && p.payload['via'] !== 'ask_reply';
    const isSalonHandover =
      p.kind === 'question' &&
      p.payload['kind'] === 'handover' &&
      p.payload['stage'] === 'salon_turn';
    if (!isSalonReply && !isSalonHandover) continue;
    const idx = participants.indexOf(p.fromMember);
    if (idx >= 0) return idx;
  }
  return undefined;
}

/** 计算圆桌已发生的最高真实公开轮次（含 ask_human 发言帖与 salon_turn 触发帖，绝不复用过滤 ask_human 的投票历史以防绕过 maxRounds）。 */
export function extractMaxSalonPublicRound(
  posts: readonly PostView[],
  defaultRound = 1,
): number {
  let maxRound = defaultRound;
  for (const p of posts) {
    if (p.payload['stage'] !== 'salon_turn' || p.payload['via'] === 'ask_reply') continue;
    if (p.kind !== 'reply' && p.kind !== 'note' && p.kind !== 'question') continue;
    const round = p.payload['round'];
    if (typeof round === 'number' && Number.isSafeInteger(round) && round > maxRound) {
      maxRound = round;
    }
  }
  return maxRound;
}

/** 汇总同 Q 下延迟记录的同伴失败锚点；当原因为 ask_human 时合并全部 ask_human 条目的提问者与问题帖 ID。 */
export function mergeScopedPeerFailureAnchor(
  failures: readonly PeerActionFailureSample[] | undefined,
  extraAskers: readonly string[] = [],
  extraQIds: readonly number[] = [],
): {
  readonly reason: string | null;
  readonly sourceRunId?: string;
  readonly askerMemberIds?: readonly string[];
  readonly questionPostIds?: readonly number[];
} {
  const first = failures && failures.length > 0 ? failures[0]! : null;
  const reason = first ? (typeof first === 'string' ? first : first.reason) : null;
  const askers: string[] = [];
  const qIds: number[] = [];
  let sourceRunId: string | undefined;
  const entries =
    reason === 'ask_human'
      ? (failures ?? []).filter((f) => typeof f !== 'string' && f.reason === 'ask_human')
      : first
        ? [first]
        : [];
  for (const e of entries) {
    if (typeof e === 'string') continue;
    if (!sourceRunId && e.sourceRunId) sourceRunId = e.sourceRunId;
    for (const m of e.askerMemberIds ?? []) {
      if (m && !askers.includes(m)) askers.push(m);
    }
    for (const q of e.questionPostIds ?? []) {
      if (!qIds.includes(q)) qIds.push(q);
    }
  }
  for (const m of extraAskers) {
    if (m && !askers.includes(m)) askers.push(m);
  }
  for (const q of extraQIds) {
    if (!qIds.includes(q)) qIds.push(q);
  }
  return {
    reason,
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(askers.length > 0 ? { askerMemberIds: askers } : {}),
    ...(qIds.length > 0 ? { questionPostIds: qIds } : {}),
  };
}

/** 收集同征询 Q 下已落账的普通成员直接 ask_human 答卷（用于与并行顾问延迟/当前 ask_human 合并，避免漏掉普通成员）。 */
export function collectDirectAskHumanReplies(
  posts: readonly PostView[],
  solicitPostId: number | undefined,
): { readonly askerMemberIds: readonly string[]; readonly questionPostIds: readonly number[] } {
  if (!solicitPostId) return { askerMemberIds: [], questionPostIds: [] };
  const askers: string[] = [];
  const qIds: number[] = [];
  for (const p of posts) {
    if (p.kind !== 'reply' || p.refPostId !== solicitPostId) continue;
    const parsed = parseReplyPostAction(p);
    if (!parsed.ok || parsed.action?.action !== 'ask_human') continue;
    if (p.fromMember && !askers.includes(p.fromMember)) askers.push(p.fromMember);
    if (!qIds.includes(p.id)) qIds.push(p.id);
  }
  return { askerMemberIds: askers, questionPostIds: qIds };
}
