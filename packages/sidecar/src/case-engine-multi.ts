// packages/sidecar/src/case-engine-multi.ts — CaseEngine 多代理启动、恢复预留、结算推进与停稳后交接编排

import path from 'node:path';
import {
  ContractError,
  buildProtocolExitFact,
  isActiveRunStatus,
  type DriverRegistryPort,
  type DriverRunOutcomePort,
  type ProtocolTurnContext,
  type ResolvedResumePlan,
  type ReviewBasis,
  type SignalsPort,
  type StopEvidence,
  type StorePort,
  type TerminalRunStatus,
  type TurnStage,
  type WorktreeAttachment,
  type WorktreeFreezeResult,
} from '@ovsr/protocol';
import { isStopEvidenceSettled, normalizeWinPath } from '@ovsr/platform';
import type { FrozenDeliveryRef } from '@ovsr/drivers';
import type {
  CaseDetailView,
  ReserveCaseRunsInput,
  ReserveRunSpec,
  RunDetailView,
  SettleAndAdvanceResult,
  StoreHandle,
} from '@ovsr/store';
import {
  buildMultiSettlementPlan,
  compilePlanFromCaseDetail,
  extractRunTurnContext,
  parseFullReportOvsrAction,
  type PendingHandoverPlan,
} from './case-advance.ts';
import type { LaunchRunRequest } from './dispatch-parse.ts';
import {
  REPORT_PREVIEW_LIMIT,
  SUMMARY_PREVIEW_LIMIT,
  mergeStopEvidence,
  truncateText,
} from './engine-helpers.ts';
import type { PeerInlineHub } from './peer-inline.ts';

/** 查找 review_loop 上一次有效冻结交付（用于 rework 对比判定 rework_no_change）。 */
export function findPreviousEffectiveFrozenDelivery(
  store: StorePort,
  caseId: string,
  excludeRunId: string,
): FrozenDeliveryRef | null {
  const fullStore = store as Partial<StoreHandle>;
  const detail = (
    fullStore.queryCaseDetailView
      ? fullStore.queryCaseDetailView(caseId, { viewer: 'internal_gather', limit: 500 })
      : store.queryCaseDetail(caseId)
  ) as CaseDetailView | null;
  if (!detail) return null;

  const candidates = detail.posts
    .filter(
      (p) =>
        p.kind === 'delivery' &&
        p.sourceRunId !== excludeRunId &&
        p.payload['effective'] !== false,
    )
    .reverse();

  const preferred =
    detail.currentV > 0 ? candidates.find((p) => p.id === detail.currentV) ?? candidates[0] : candidates[0];
  if (!preferred) return null;

  const basis = preferred.payload['reviewBasis'] as Record<string, unknown> | undefined;
  const filesPath =
    (typeof basis?.['filesPath'] === 'string' ? basis['filesPath'] : undefined) ??
    (typeof preferred.payload['filesPath'] === 'string'
      ? (preferred.payload['filesPath'] as string)
      : undefined);
  const diffPath =
    (typeof basis?.['diffPath'] === 'string' ? basis['diffPath'] : undefined) ??
    (typeof preferred.payload['diffPath'] === 'string'
      ? (preferred.payload['diffPath'] as string)
      : undefined);
  if (!filesPath || !diffPath) return null;
  return {
    runId: preferred.sourceRunId ?? undefined,
    filesPath,
    diffPath,
  };
}

/** 从账本还原任意已预留 Run 的 LaunchRunRequest（自动装配 worktree 复用与轮内 peer-mcp 注入）。 */
export function buildLaunchRequestForStoredRun(params: {
  readonly store: StoreHandle;
  readonly runId: string;
  readonly peerInline: PeerInlineHub;
  readonly worktreeOverride?: WorktreeAttachment;
  readonly injectSavepointError?: () => void;
}): LaunchRunRequest | null {
  const { store, runId, peerInline } = params;
  const runDetail = store.queryRunDetail(runId, 'internal_gather');
  if (!runDetail) return null;
  const caseDetail = store.queryCaseDetail(runDetail.caseId, { viewer: 'internal_gather', limit: 500 });
  if (!caseDetail) return null;

  const plan = compilePlanFromCaseDetail(caseDetail);
  const member = plan.members.find((m) => m.id === runDetail.memberId) ?? plan.members[0]!;
  const tc = extractRunTurnContext(runDetail, caseDetail.template);
  const ws = runDetail.workspace;

  const lc = ws?.lifecycle ?? {};
  const checkoutRoot = ws?.checkoutRoot ?? caseDetail.projectRoot;
  // direct 共享工作区严禁读取全局 lifecycle_json 的 cwdRel/worktreeCwd，一律按 Case 自身冻结坐标还原
  let cwdRel: string;
  let cwd: string;
  if (ws?.kind === 'worktree') {
    cwdRel = typeof lc['cwdRel'] === 'string' && lc['cwdRel'].length > 0 ? lc['cwdRel'] : '.';
    cwd =
      typeof lc['worktreeCwd'] === 'string' && lc['worktreeCwd'].length > 0
        ? lc['worktreeCwd']
        : cwdRel === '.'
          ? checkoutRoot
          : normalizeWinPath(path.join(checkoutRoot, cwdRel));
  } else {
    const caseCwdRel = caseDetail.config['caseCwdRel'];
    const caseCwd = caseDetail.config['caseCwd'];
    cwdRel = typeof caseCwdRel === 'string' && caseCwdRel.length > 0 ? caseCwdRel : '.';
    cwd =
      typeof caseCwd === 'string' && caseCwd.length > 0
        ? caseCwd
        : cwdRel === '.'
          ? checkoutRoot
          : normalizeWinPath(path.join(checkoutRoot, cwdRel));
  }

  let worktree: WorktreeAttachment | undefined = params.worktreeOverride;
  let reuseWorktree: LaunchRunRequest['reuseWorktree'];
  let expectedLockedCheckout: LaunchRunRequest['expectedLockedCheckout'];

  if (!worktree && ws && ws.kind === 'worktree') {
    const sourceCheckoutRoot =
      typeof lc['sourceCheckoutRoot'] === 'string' && lc['sourceCheckoutRoot'].length > 0
        ? lc['sourceCheckoutRoot']
        : caseDetail.projectRoot;
    reuseWorktree = {
      worktreePath: ws.checkoutRoot,
      expectedCheckoutRoot: sourceCheckoutRoot,
      cwdRel,
      baselineCommit: ws.baseCommit,
      scope: plan.scope,
    };
    expectedLockedCheckout = {
      checkoutRoot: ws.checkoutRoot,
      checkoutKey: ws.checkoutKey,
      sourceCheckoutRoot,
    };
  }

  const isInlineChild = runDetail.input['inlinePeerAsk'] === true;
  const solicitPostForSession = tc.solicitPostId
    ? caseDetail.posts.find((p) => p.id === tc.solicitPostId)
    : undefined;
  // 盲审（review / salon_blind / 盲 consult）与 ask_reply 强制独立会话，严禁继承 resumeSessionId/sessionId 绕读旧线程
  const isFormalReviewTurn =
    tc.stage === 'review' &&
    runDetail.input['resumeKind'] !== 'continue' &&
    (caseDetail.template !== 'review_loop' || plan.reviewers.includes(runDetail.memberId));
  const forceIndependentSession =
    isInlineChild ||
    tc.via === 'ask_reply' ||
    isFormalReviewTurn ||
    tc.stage === 'salon_blind' ||
    (tc.stage === 'consult' &&
      (solicitPostForSession?.payload['independentReview'] === true || plan.independentReview === true));

  const peerPrep = isInlineChild
    ? { inlinePeerActive: false, allowedTargets: [] as readonly string[] }
    : peerInline.prepareForParentRun({
        parentRunId: runDetail.runId,
        caseId: caseDetail.caseId,
        segment: runDetail.segment,
        plan,
        member,
        turnContext: tc,
        workspaceId: runDetail.workspaceId,
      });

  const cfgSourceRunId =
    typeof caseDetail.config['sourceRunId'] === 'string' && caseDetail.config['sourceRunId'].length > 0
      ? (caseDetail.config['sourceRunId'] as string)
      : undefined;
  const cfgSourceMode =
    caseDetail.config['sourceMode'] === 'changes' || caseDetail.config['sourceMode'] === 'default'
      ? (caseDetail.config['sourceMode'] as 'default' | 'changes')
      : undefined;

  // 单发 dispatch / 既有单成员 Case 恢复时，同时从 raw member 与首个历史 Run input 兜底还原模型、临时策略与会话坐标
  const rawMemberObj = (caseDetail.members.find((m) => m['id'] === member.id) ?? {}) as Record<string, unknown>;
  const firstRunDetail =
    caseDetail.runs.length > 0 && caseDetail.runs[0]!.runId !== runDetail.runId
      ? store.queryRunDetail(caseDetail.runs[0]!.runId, 'internal_gather')
      : runDetail;
  const firstInput = firstRunDetail?.input ?? {};
  const optMetaStr = (key: string): string | undefined => {
    const fromRun = runDetail.input[key];
    if (typeof fromRun === 'string' && fromRun.length > 0) return fromRun;
    const fromRaw = rawMemberObj[key];
    if (typeof fromRaw === 'string' && fromRaw.length > 0) return fromRaw;
    const fromFirst = firstInput[key];
    if (typeof fromFirst === 'string' && fromFirst.length > 0) return fromFirst;
    return undefined;
  };
  const resolvedEphemeral =
    forceIndependentSession
      ? ('ephemeral' as const)
      : ((optMetaStr('ephemeralTriState') as LaunchRunRequest['ephemeralTriState'] | undefined) ??
          member.ephemeralTriState);
  const resolvedKeepSessionDir =
    typeof rawMemberObj['keepSessionDir'] === 'boolean'
      ? (rawMemberObj['keepSessionDir'] as boolean)
      : typeof firstInput['keepSessionDir'] === 'boolean'
        ? (firstInput['keepSessionDir'] as boolean)
        : undefined;
  const resolvedSourceRunId = cfgSourceRunId ?? optMetaStr('sourceRunId');
  const resolvedSourceMode =
    cfgSourceMode ??
    (optMetaStr('sourceMode') === 'changes' || optMetaStr('sourceMode') === 'default'
      ? (optMetaStr('sourceMode') as 'default' | 'changes')
      : undefined);

  return {
    runId: runDetail.runId,
    caseId: caseDetail.caseId,
    segment: runDetail.segment,
    memberId: runDetail.memberId,
    role: member.role,
    adapter: runDetail.adapter,
    purpose: runDetail.purpose,
    access: runDetail.access,
    brief: caseDetail.brief,
    ephemeralTriState: resolvedEphemeral,
    cwd,
    cwdRel,
    sessionKey: runDetail.sessionKey ?? undefined,
    memoryKey: runDetail.memoryKey ?? undefined,
    entryPaths: plan.entryPaths,
    imagePaths: plan.imagePaths,
    scope: plan.scope,
    ...(resolvedSourceRunId ? { sourceRunId: resolvedSourceRunId } : {}),
    ...(resolvedSourceMode ? { sourceMode: resolvedSourceMode } : {}),
    worktree,
    reuseWorktree,
    expectedLockedCheckout,
    resumeSessionId: forceIndependentSession ? undefined : (member.resumeSessionId ?? optMetaStr('resumeSessionId')),
    sessionId: forceIndependentSession ? undefined : (member.sessionId ?? optMetaStr('sessionId')),
    ...(resolvedKeepSessionDir !== undefined ? { keepSessionDir: resolvedKeepSessionDir } : {}),
    model: member.model ?? optMetaStr('model'),
    thoughtLevel: member.thoughtLevel ?? optMetaStr('thoughtLevel'),
    mode: member.mode ?? optMetaStr('mode'),
    resumeMessage:
      typeof runDetail.input['resumeMessage'] === 'string'
        ? runDetail.input['resumeMessage']
        : undefined,
    isMultiMember:
      caseDetail.template !== 'single' ||
      isInlineChild ||
      tc.via !== undefined ||
      tc.stage !== 'single',
    inlinePeerActive: peerPrep.inlinePeerActive,
    allowedAskTargets: peerPrep.allowedTargets,
    mcpServers: peerPrep.mcpServers,
    peerToolApproval: peerPrep.peerToolApproval,
    injectSavepointError: params.injectSavepointError,
  };
}

/** 消费 Store 确认的 ResolvedResumePlan 构造单事务后继预留入参。 */
export function buildReserveInputForResumePlan(params: {
  readonly store: StoreHandle;
  readonly instanceId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly plan: ResolvedResumePlan;
  readonly message?: string;
}): ReserveCaseRunsInput {
  const { store, instanceId, caseId, segment, plan, message } = params;
  const caseDetail = store.queryCaseDetail(caseId, { viewer: 'internal_gather', limit: 500 })!;
  const compiled = compilePlanFromCaseDetail(caseDetail);
  const memberById = new Map(compiled.members.map((m) => [m.id, m]));

  // 解析默认复用工作区（同案最新有效交付工作区或最新非轮内子 Run 工作区，严禁被轮内子 Run 干扰）
  let defaultWsId: string | null = caseDetail.workspaces[0]?.id ?? null;
  if (plan.deliveryPostId) {
    const dPost = caseDetail.posts.find((p) => p.id === plan.deliveryPostId);
    if (dPost?.sourceRunId) {
      const dRun = store.queryRunDetail(dPost.sourceRunId, 'internal_gather');
      if (dRun?.workspaceId) defaultWsId = dRun.workspaceId;
    }
  } else if (caseDetail.runs.length > 0) {
    for (let i = caseDetail.runs.length - 1; i >= 0; i -= 1) {
      const candidate = store.queryRunDetail(caseDetail.runs[i]!.runId, 'internal_gather');
      if (!candidate || candidate.input['inlinePeerAsk'] === true) continue;
      if (candidate.workspaceId) {
        defaultWsId = candidate.workspaceId;
        break;
      }
    }
  }

  // 收集成员历史非轮内 Run 的 sessionKey/memoryKey 兜底，确保普通 single dispatch 恢复不丢失资源互斥键
  const priorKeysByMember = new Map<string, { readonly sessionKey: string | null; readonly memoryKey: string | null }>();
  for (let i = caseDetail.runs.length - 1; i >= 0; i -= 1) {
    const r = caseDetail.runs[i]!;
    if (priorKeysByMember.has(r.memberId)) continue;
    const rd = store.queryRunDetail(r.runId, 'internal_gather');
    if (!rd || rd.input['inlinePeerAsk'] === true) continue;
    if (rd.sessionKey || rd.memoryKey) {
      priorKeysByMember.set(r.memberId, { sessionKey: rd.sessionKey, memoryKey: rd.memoryKey });
    }
  }

  const isReviewSolicit = plan.kind === 'review';
  const isBlindConsultRetry =
    compiled.template === 'consult' &&
    compiled.independentReview === true &&
    plan.stage === 'consult' &&
    (plan.kind === 'retry' || plan.kind === 'continue');
  const isBlindSalonRetry =
    compiled.template === 'salon' &&
    plan.stage === 'salon_blind' &&
    plan.kind === 'retry';
  const isBlindSolicit = isReviewSolicit || isBlindConsultRetry || isBlindSalonRetry;
  const isNonFormalReviewLoopReadOnly =
    compiled.template === 'review_loop' && !plan.writesWorkspace && plan.kind !== 'review';

  const stage: TurnStage = plan.stage;
  const runs: ReserveRunSpec[] = plan.targetMembers.map((memberId) => {
    const member = memberById.get(memberId)!;
    const access = plan.writesWorkspace ? ('write' as const) : ('read' as const);
    const purpose = isNonFormalReviewLoopReadOnly
      ? member.purpose
      : stage === 'review'
        ? 'review'
        : stage === 'rework'
          ? 'rework'
          : stage === 'implement'
            ? 'implement'
            : member.purpose;
    const turnContext: ProtocolTurnContext = {
      stage,
      ...(plan.consumeReturnHoldAskPostId ? { via: 'ask_return' as const } : {}),
      ...(plan.cycle !== undefined ? { cycle: plan.cycle } : {}),
      ...(plan.round !== undefined ? { round: plan.round } : {}),
      ...(plan.deliveryPostId ? { deliveryPostId: plan.deliveryPostId } : {}),
      ...(plan.broadcastPostId ? { broadcastPostId: plan.broadcastPostId } : {}),
      ...(plan.solicitPostId && !isBlindSolicit && !isNonFormalReviewLoopReadOnly
        ? { solicitPostId: plan.solicitPostId }
        : {}),
    };
    const priorKeys = priorKeysByMember.get(member.id);
    return {
      memberId: member.id,
      adapter: member.adapter,
      purpose,
      access,
      workspaceId: defaultWsId,
      sessionKey: member.sessionKey ?? priorKeys?.sessionKey ?? null,
      memoryKey: member.memoryKey ?? priorKeys?.memoryKey ?? null,
      inputPayload: {
        brief: compiled.brief,
        resumeKind: plan.kind,
        ...(message ? { resumeMessage: message } : {}),
        ...(plan.consumeReturnHoldAskPostId ? { askPostId: plan.consumeReturnHoldAskPostId } : {}),
      },
      turnContext,
    };
  });

  const triggerPost: ReserveCaseRunsInput['triggerPost'] = isBlindSolicit
    ? {
        kind: 'question',
        toMembers: [...plan.targetMembers],
        payload: {
          kind: 'solicit',
          stage,
          independentReview: true,
          ...(plan.deliveryPostId ? { deliveryPostId: plan.deliveryPostId } : {}),
          ...(plan.cycle !== undefined ? { cycle: plan.cycle } : {}),
          ...(message ? { message } : {}),
        },
      }
    : {
        kind: 'note',
        toMembers: [...plan.targetMembers],
        payload: {
          kind: 'resume_turn',
          resumeKind: plan.kind,
          stage,
          ...(plan.cycle !== undefined ? { cycle: plan.cycle } : {}),
          ...(plan.round !== undefined ? { round: plan.round } : {}),
          ...(message ? { message } : {}),
        },
      };

  return {
    caseId,
    segment,
    instanceId,
    kind: 'resume',
    stage,
    cycle: plan.cycle,
    triggerPost,
    setCurrentQ: isBlindSolicit,
    independentReview: isBlindSolicit,
    consumeReturnHoldAskPostId: plan.consumeReturnHoldAskPostId,
    runs,
  };
}

/** 发射多成员结算后的 Run 级与段级 .done 信号。 */
export async function emitMultiSettlementSignals(
  signals: SignalsPort,
  settled: SettleAndAdvanceResult,
  segment: number,
  track: (p: Promise<unknown>) => void,
): Promise<void> {
  const endedAt = new Date().toISOString();
  const tasks: Array<Promise<unknown>> = [
    signals
      .writeDone(settled.runId, {
        v: 1,
        runId: settled.runId,
        status: settled.runStatus,
        endedAt,
      })
      .catch(() => {}),
  ];
  const caseSignalStatus =
    settled.caseState === 'closed'
      ? 'completed'
      : settled.caseState === 'waiting'
        ? 'awaiting_human'
        : null;
  if (caseSignalStatus) {
    tasks.push(
      signals
        .writeDone(`${settled.caseId}.s${segment}`, {
          v: 1,
          runId: settled.runId,
          status: caseSignalStatus,
          endedAt,
        })
        .catch(() => {}),
    );
  }
  const all = Promise.all(tasks);
  track(all);
  await all;
}

/**
 * 多代理 Run 终态结算与推进编排（单外层事务 + SAVEPOINT + 停稳后 handover 复核 + 轮内子 Run 回调）。
 */
export async function settleMultiMemberRun(params: {
  readonly req: LaunchRunRequest;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly drivers: DriverRegistryPort;
  readonly signals: SignalsPort;
  readonly peerInline: PeerInlineHub;
  readonly outcome: DriverRunOutcomePort;
  readonly recordedStopEvidence: StopEvidence | undefined;
  readonly stopErrored: boolean;
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg: string | undefined;
  readonly freezeResult: WorktreeFreezeResult | null;
  readonly reviewBasis: ReviewBasis | null;
  readonly rawReport: string | undefined;
  readonly stoppedDuringSettlement: boolean;
  readonly isCaseStoppedOrFrozen: (runId: string) => boolean;
  readonly enqueueRunOp: <T>(runId: string, op: () => Promise<T> | T) => Promise<T>;
  readonly trackSignal: (p: Promise<unknown>) => void;
  readonly launchStoredRun: (runId: string) => void;
}): Promise<void> {
  const {
    req,
    instanceId,
    store,
    signals,
    peerInline,
    outcome,
    recordedStopEvidence,
    stopErrored,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    rawReport,
    stoppedDuringSettlement,
    isCaseStoppedOrFrozen,
    enqueueRunOp,
    trackSignal,
    launchStoredRun,
  } = params;

  const summary = truncateText(outcome.summary ?? rawReport, SUMMARY_PREVIEW_LIMIT);
  const preview = truncateText(rawReport ?? outcome.summary, REPORT_PREVIEW_LIMIT);

  let pendingHandover: PendingHandoverPlan | null = null;
  let inlineParentRunId: string | null = null;

  const settled = await enqueueRunOp(req.runId, () => {
    const runDetail = store.queryRunDetail(req.runId, 'internal_gather') as RunDetailView | null;
    if (!runDetail || !isActiveRunStatus(runDetail.status)) return null;
    const caseDetail = store.queryCaseDetail(runDetail.caseId, {
      viewer: 'internal_gather',
      limit: 500,
    });
    if (!caseDetail) return null;

    const isInlineChildRun = runDetail.input['inlinePeerAsk'] === true;
    if (isInlineChildRun && typeof runDetail.input['parentRunId'] === 'string') {
      inlineParentRunId = runDetail.input['parentRunId'];
    }

    const isPreStartBlocked = outcome.preStartBlocked === true && runDetail.sendState === 'none';
    const isCancelledBeforeSend =
      outcome.status === 'cancelled' &&
      outcome.reason === 'cancelled_before_send' &&
      runDetail.sendState === 'none';
    const mergedEvidence = mergeStopEvidence(recordedStopEvidence, outcome.stopEvidence);
    const hasUnsettled =
      stopErrored || (mergedEvidence !== null && !isStopEvidenceSettled(mergedEvidence));

    let effectiveStatus: TerminalRunStatus = outcome.status;
    let effectiveReason: string | null = isPreStartBlocked
      ? (outcome.reason ?? 'pre_start_blocked')
      : (outcome.reason ?? null);
    if (hasUnsettled) {
      effectiveStatus = 'unknown';
      effectiveReason = mergedEvidence?.residualRisk ?? 'stop_failed';
    } else if (artifactWriteFailed && effectiveStatus === 'completed') {
      effectiveStatus = 'failed';
      effectiveReason = 'artifact_write_failed';
    }

    const plan = compilePlanFromCaseDetail(caseDetail);
    const tc = extractRunTurnContext(runDetail, caseDetail.template);
    const parsedAction =
      effectiveStatus === 'completed'
        ? parseFullReportOvsrAction({
            rawReport,
            artifactWriteFailed,
            reportComplete: outcome.endTurnReceived !== false,
            fallbackOutcomeAction: outcome.ovsrAction,
            turnContext: tc,
          })
        : { ok: true as const, implicit: true, action: { action: 'complete' as const } };

    const resultPayload: Record<string, unknown> = {};
    if (outcome.result) {
      for (const [k, v] of Object.entries(outcome.result)) {
        if (k === 'reportText' || k === 'stopEvidence' || k === 'ovsrAction') continue;
        if (v !== undefined) resultPayload[k] = v;
      }
    }
    if (outcome.usageSummary && resultPayload['usageSummary'] === undefined) {
      resultPayload['usageSummary'] = outcome.usageSummary;
    }
    if (summary !== undefined) resultPayload['summary'] = summary;
    if (preview !== undefined) resultPayload['preview'] = preview;
    if (artifactPath !== null) {
      resultPayload['artifactPath'] = artifactPath;
      resultPayload['reportPath'] = artifactPath;
    }
    if (outcome.endTurnReceived === true) resultPayload['endTurnReceived'] = true;
    if (reviewBasis) resultPayload['reviewBasis'] = reviewBasis;
    if (freezeResult) {
      resultPayload['filesPath'] = freezeResult.filesPath;
      resultPayload['diffPath'] = freezeResult.diffPath;
      resultPayload['manifest'] = freezeResult.manifest;
    }
    if (artifactWriteFailed) {
      resultPayload['artifactError'] = truncateText(artifactErrorMsg, REPORT_PREVIEW_LIMIT);
    }

    const sameAsPrev =
      reviewBasis?.kind === 'frozen' &&
      reviewBasis.comparedToRunId !== undefined &&
      !reviewBasis.hasChanges;

    const multiPlan = buildMultiSettlementPlan({
      store,
      caseDetail,
      runDetail,
      plan,
      parsedAction,
      reviewBasis,
      sameAsPreviousDelivery: sameAsPrev,
      effectiveStatus,
      effectiveReason,
      summary,
      preview,
      artifactPath,
      onPendingHandover: (ho) => {
        pendingHandover = ho;
      },
    });

    // 轮内子 Run 结算绝不进入 stoppedDuringSettlement 切案分支；
    // 非轮内 Run 若 stop 已针对本 Run 发出且驱动自然收到 end_turn 落为 completed，保留真实 completed 报告但阻断继续派发后继
    const effectiveStoppedDuringSettlement = isInlineChildRun
      ? false
      : stoppedDuringSettlement || (effectiveStatus === 'completed' && isCaseStoppedOrFrozen(req.runId));

    return store.settleRunAndAdvanceWithSavepoint({
      runId: req.runId,
      instanceId,
      status: effectiveStatus,
      reason: effectiveReason,
      bindingPatch: outcome.bindingPatch,
      result: resultPayload,
      stopEvidence: mergedEvidence,
      stoppedDuringSettlement: effectiveStoppedDuringSettlement,
      preStartBlocked: isPreStartBlocked,
      refundBudget: !hasUnsettled && (isPreStartBlocked || isCancelledBeforeSend),
      usedReturnHoldAskPostId: multiPlan.usedReturnHoldAskPostId,
      reply: multiPlan.reply,
      delivery: multiPlan.delivery,
      planAdvance: multiPlan.planAdvance,
      injectSavepointError: req.injectSavepointError,
    });
  });

  if (!settled) return;

  // 若为轮内 peer-ask 子 Run，立即通知等待者（绝不推进 Case）
  if (inlineParentRunId) {
    peerInline.notifyInlineChildSettled({
      childRunId: settled.runId,
      parentRunId: inlineParentRunId,
      status: settled.runStatus,
      reason: outcome.reason ?? null,
      replyPostId: settled.replyPostId,
      fullReportText: rawReport ?? outcome.summary ?? '',
    });
  } else {
    peerInline.cleanupParent(req.runId);
  }

  // handover 停稳后复核与原子移交（紧接前任释放同步执行、零异步空窗；复核被阻断时将空闲 running 案切入 waiting）
  let handoverReservedRunIds: readonly string[] = [];
  let handoverWaited = false;
  if (pendingHandover && settled.runStatus === 'completed' && settled.caseState === 'running') {
    const ho: PendingHandoverPlan = pendingHandover;
    const transitionBlockedHandover = (
      exitClass: 'interrupted' | 'needs_ruling' | 'fault',
      reason: string,
    ): void => {
      const tr = store.transitionIdleCaseToWaiting({
        caseId: ho.caseId,
        segment: ho.segment,
        sourceTag: 'handover_blocked',
        exitFact: buildProtocolExitFact({
          class: exitClass,
          reason,
          anchor: {
            stage: ho.stage,
            ...(ho.cycle !== undefined ? { cycle: ho.cycle } : {}),
            sourceRunId: ho.fromRunId,
          },
        }),
      });
      if (tr.transitioned) handoverWaited = true;
    };

    if (isCaseStoppedOrFrozen(ho.fromRunId)) {
      transitionBlockedHandover('interrupted', 'case_stopped');
    } else {
      const latestCase = store.queryCaseStatus(ho.caseId);
      if (!latestCase || latestCase.state !== 'running' || latestCase.segment !== ho.segment) {
        // Case 已非当前 running 段，不再交接
      } else if (latestCase.unresolvedRunIds.length > 0) {
        transitionBlockedHandover('fault', 'unresolved_runs');
      } else {
        try {
          const reserved = store.reserveCaseRuns({
            caseId: ho.caseId,
            segment: ho.segment,
            instanceId,
            kind: 'handover',
            stage: ho.stage,
            cycle: ho.cycle,
            requirePredecessorSettledRunId: ho.fromRunId,
            triggerPost: {
              kind: 'question',
              fromMember: ho.fromMemberId,
              toMembers: [ho.toMember.id],
              refPostId: ho.originSolicitPostId ?? null,
              sourceRunId: ho.fromRunId,
              payload: {
                kind: 'handover',
                nextStep: ho.nextStep,
                ...(ho.refs && ho.refs.length > 0 ? { refs: [...ho.refs] } : {}),
                stage: ho.stage,
                ...(ho.cycle !== undefined ? { cycle: ho.cycle } : {}),
                ...(ho.round !== undefined ? { round: ho.round } : {}),
                ...(ho.originSolicitPostId ? { originSolicitPostId: ho.originSolicitPostId } : {}),
              },
            },
            runs: [
              {
                memberId: ho.toMember.id,
                adapter: ho.toMember.adapter,
                purpose: ho.purpose,
                access: ho.access,
                workspaceId: ho.workspaceId,
                sessionKey: ho.toMember.sessionKey,
                memoryKey: ho.toMember.memoryKey,
                inputPayload: {
                  nextStep: ho.nextStep,
                  ...(ho.refs && ho.refs.length > 0 ? { refs: [...ho.refs] } : {}),
                  originMemberId: ho.fromMemberId,
                  ...(ho.originSolicitPostId ? { originSolicitPostId: ho.originSolicitPostId } : {}),
                },
                turnContext: {
                  stage: ho.stage,
                  via: 'handover',
                  originRunId: ho.fromRunId,
                  ...(ho.cycle !== undefined ? { cycle: ho.cycle } : {}),
                  ...(ho.round !== undefined ? { round: ho.round } : {}),
                  ...(ho.originSolicitPostId ? { solicitPostId: ho.originSolicitPostId } : {}),
                },
              },
            ],
          });
          if (reserved.ok) {
            handoverReservedRunIds = reserved.reservedRunIds;
          } else if (reserved.caseState === 'waiting') {
            handoverWaited = true;
          }
        } catch (err) {
          const reason = err instanceof ContractError && err.reason ? err.reason : 'handover_rejected';
          const exitClass = reason === 'blind_review_pending' ? 'needs_ruling' : 'fault';
          transitionBlockedHandover(exitClass, reason);
        }
      }
    }
  }

  await emitMultiSettlementSignals(signals, settled, req.segment, trackSignal);
  if (handoverWaited) {
    const sig = signals
      .writeDone(`${req.caseId}.s${req.segment}`, {
        v: 1,
        runId: req.runId,
        status: 'awaiting_human',
        endedAt: new Date().toISOString(),
      })
      .catch(() => {});
    trackSignal(sig);
  }

  // 拉起 SAVEPOINT 内或 handover 原子预留的后继 Run
  for (const nextRunId of [...settled.reservedRunIds, ...handoverReservedRunIds]) {
    launchStoredRun(nextRunId);
  }
}
