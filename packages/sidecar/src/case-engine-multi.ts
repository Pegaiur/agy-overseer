// packages/sidecar/src/case-engine-multi.ts — CaseEngine 多代理启动、恢复预留、结算推进与停稳后交接编排

import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  isActiveRunStatus,
  type DriverRegistryPort,
  type DriverRunOutcomePort,
  type ProtocolTurnContext,
  type ReviewBasis,
  type RunLiveness,
  type SignalsPort,
  type StopEvidence,
  type WorktreeAttachment,
  type WorktreeFreezeResult,
} from '@ovsr/protocol';
import type {
  RunDetailView,
  SettleAndAdvanceResult,
  StoreHandle,
} from '@ovsr/store';
import {
  assessMultiRunDelivery,
  buildMultiSettlementPlan,
  compilePlanFromCaseDetail,
  extractRunTurnContext,
  parseFullReportOvsrAction,
  type PendingHandoverPlan,
} from './case-advance.ts';
import {
  resolveRunDeadlineAt,
  resolveStoredRunLaunchWorkspace,
} from './case-launch-context.ts';
import {
  deriveFallbackProjectName,
  resolveRunThreadTitle,
  type LaunchRunRequest,
} from './dispatch-parse.ts';
import {
  REPORT_PREVIEW_LIMIT,
  SUMMARY_PREVIEW_LIMIT,
  buildSettlementSignalTasks,
  truncateText,
  writeDoneSignalSafe,
} from './engine-helpers.ts';
import type { SidecarDiagnosticRecorder } from './diagnostics-ring.ts';
import { assertHandoverTargetCapabilities } from './image-delivery-policy.ts';
import { resolveOutcomeSettlement } from './settlement-diagnostics.ts';
import {
  executeSettlementWithGuard,
  type UnresolvedSettlementFaultTracker,
} from './settlement-guard.ts';
import type { PeerInlineHub } from './peer-inline.ts';
import { prepareReservationSessionAndKeys } from './session-wiring.ts';

export {
  buildReserveInputForResumePlan,
  findPreviousEffectiveFrozenDelivery,
  isStoredRunInReworkStage,
} from './case-engine-resume.ts';

/** 从账本还原任意已预留 Run 的 LaunchRunRequest（自动装配 worktree 隔离/复用、deadlineAt 对齐与轮内 peer-mcp 注入）。 */
export function buildLaunchRequestForStoredRun(params: {
  readonly store: StoreHandle;
  readonly runId: string;
  readonly peerInline: PeerInlineHub;
  readonly worktreeOverride?: WorktreeAttachment;
  readonly injectSavepointError?: () => void;
  readonly now?: () => number;
  readonly runDeadlineMs?: number;
}): LaunchRunRequest | null {
  const { store, runId, peerInline } = params;
  const runDetail = store.queryRunDetail(runId, 'internal_gather');
  if (!runDetail) return null;
  const caseDetail = store.queryCaseDetailAllPosts(runDetail.caseId, { viewer: 'internal_gather' });
  if (!caseDetail) return null;

  const plan = compilePlanFromCaseDetail(caseDetail);
  const member = plan.members.find((m) => m.id === runDetail.memberId) ?? plan.members[0]!;
  const tc = extractRunTurnContext(runDetail, caseDetail.template);
  const isInlineChild = runDetail.input['inlinePeerAsk'] === true;

  // 仅 single 模板或缺失 workspaceMode 的历史案回溯首个历史 Run input；多成员严禁跨席借用首条 Run 的 threadId
  const rawMemberObj = (caseDetail.members.find((m) => m['id'] === member.id) ?? {}) as Record<string, unknown>;
  const firstRunDetail =
    caseDetail.runs.length > 0 && caseDetail.runs[0]!.runId !== runDetail.runId
      ? store.queryRunDetail(caseDetail.runs[0]!.runId, 'internal_gather')
      : runDetail;
  const firstRunInputRaw = firstRunDetail?.input ?? {};

  const launchWs = resolveStoredRunLaunchWorkspace({
    caseDetail,
    runDetail,
    plan,
    firstRunInput: firstRunInputRaw,
    turnContext: tc,
    isInlineChild,
    worktreeOverride: params.worktreeOverride,
  });
  const { cwd, cwdRel, worktree, reuseWorktree, expectedLockedCheckout } = launchWs;

  const triggerPostForSession = runDetail.triggerPostId
    ? caseDetail.posts.find((p) => p.id === runDetail.triggerPostId)
    : undefined;
  const solicitPostForSession = tc.solicitPostId
    ? caseDetail.posts.find((p) => p.id === tc.solicitPostId)
    : triggerPostForSession;
  // 盲审（review / salon_blind / 盲 consult）与 ask_reply 强制独立会话，严禁继承 resumeSessionId/sessionId 绕读旧线程
  const isFormalReviewTurn =
    tc.stage === 'review' &&
    runDetail.input['resumeKind'] !== 'continue' &&
    (caseDetail.template !== 'review_loop' || plan.reviewers.includes(runDetail.memberId));
  const isConsultTurnBlind =
    tc.stage === 'consult' &&
    runDetail.input['resumeKind'] !== 'continue' &&
    runDetail.input['resumeKind'] !== 'answer_human' &&
    (solicitPostForSession
      ? solicitPostForSession.payload['independentReview'] === true
      : runDetail.input['independentBlind'] === true);
  const forceIndependentSession =
    isInlineChild ||
    tc.via === 'ask_reply' ||
    isFormalReviewTurn ||
    tc.stage === 'salon_blind' ||
    isConsultTurnBlind;

  const parentRunIdForInline =
    isInlineChild && typeof runDetail.input['parentRunId'] === 'string'
      ? (runDetail.input['parentRunId'] as string)
      : undefined;
  const parentDeadlineAt = parentRunIdForInline
    ? peerInline.getParentDeadlineAt(parentRunIdForInline)
    : undefined;
  const deadlineAt = resolveRunDeadlineAt({
    adapter: runDetail.adapter,
    nowMs: (params.now ?? (() => Date.now()))(),
    isInlineChild,
    parentDeadlineAt,
    overrideDeadlineMs: params.runDeadlineMs,
  });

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
        deadlineAt,
      });

  const cfgSourceRunId =
    typeof caseDetail.config['sourceRunId'] === 'string' && caseDetail.config['sourceRunId'].length > 0
      ? (caseDetail.config['sourceRunId'] as string)
      : undefined;
  const cfgSourceMode =
    caseDetail.config['sourceMode'] === 'changes' || caseDetail.config['sourceMode'] === 'default'
      ? (caseDetail.config['sourceMode'] as 'default' | 'changes')
      : undefined;

  const firstInput = caseDetail.template === 'single' ? firstRunInputRaw : {};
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

  const runOwnThreadId =
    typeof runDetail.input['threadId'] === 'string' && runDetail.input['threadId'].trim().length > 0
      ? runDetail.input['threadId'].trim()
      : caseDetail.template === 'single'
        ? optMetaStr('threadId')
        : undefined;
  const resolvedWorkerId =
    (typeof runDetail.execution['workerId'] === 'string' && runDetail.execution['workerId'].length > 0
      ? (runDetail.execution['workerId'] as string)
      : undefined) ??
    (typeof rawMemberObj['workerId'] === 'string' && rawMemberObj['workerId'].length > 0
      ? (rawMemberObj['workerId'] as string)
      : undefined) ??
    member.workerId;
  const resolvedMemoryScope =
    (typeof runDetail.input['memoryScope'] === 'string' ? (runDetail.input['memoryScope'] as string) : undefined) ??
    (typeof runDetail.execution['memoryScope'] === 'string' ? (runDetail.execution['memoryScope'] as string) : undefined) ??
    (typeof rawMemberObj['memoryScope'] === 'string' ? (rawMemberObj['memoryScope'] as string) : undefined) ??
    member.memoryScope;
  const resolvedHermesHome =
    optMetaStr('hermesHome') ?? member.hermesHome;
  const isBlindTurn =
    isFormalReviewTurn ||
    tc.stage === 'salon_blind' ||
    isConsultTurnBlind ||
    runDetail.input['independentBlind'] === true;
  const threadTitle = resolveRunThreadTitle({
    caseTitle: caseDetail.title,
    brief: caseDetail.brief,
    caseId: caseDetail.caseId,
    template: caseDetail.template,
    alias: member.alias,
    memberId: runDetail.memberId,
    isBlindTurn,
  });
  const fallbackProjectName = deriveFallbackProjectName(caseDetail.projectRoot);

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
    ...(resolvedWorkerId ? { workerId: resolvedWorkerId } : {}),
    ...(resolvedMemoryScope !== undefined ? { memoryScope: resolvedMemoryScope } : {}),
    ...(resolvedHermesHome ? { hermesHome: resolvedHermesHome } : {}),
    ...(runDetail.input['independentBlind'] === true || forceIndependentSession
      ? { independentBlind: true }
      : {}),
    ...(launchWs.checkoutKey ? { checkoutKey: launchWs.checkoutKey } : {}),
    ...(runOwnThreadId ? { threadId: runOwnThreadId } : {}),
    ...(fallbackProjectName ? { fallbackProjectName } : {}),
    ...(threadTitle ? { threadTitle } : {}),
    ...(isBlindTurn ? { threadTitleKind: 'blind_placeholder' as const } : {}),
    ...(typeof runDetail.input['ephemeral'] === 'boolean'
      ? { ephemeral: runDetail.input['ephemeral'] as boolean }
      : {}),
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
    deadlineAt,
    injectSavepointError: params.injectSavepointError,
  };
}

/** 发射多成员结算后的 Run 级与段级 .done 信号（复用 engine-helpers.ts#buildSettlementSignalTasks）。 */
export async function emitMultiSettlementSignals(
  signals: SignalsPort,
  settled: SettleAndAdvanceResult,
  segment: number,
  track: (p: Promise<unknown>) => void,
  onDiagnostic?: SidecarDiagnosticRecorder,
): Promise<void> {
  const all = buildSettlementSignalTasks(signals, settled, segment, onDiagnostic);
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
  readonly stopErrored?: boolean;
  readonly stopError?: string | null;
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg: string | undefined;
  readonly freezeResult: WorktreeFreezeResult | null;
  readonly reviewBasis: ReviewBasis | null;
  readonly rawReport: string | undefined;
  readonly fallbackToolEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly fallbackLiveness?: RunLiveness;
  readonly worktreesDir?: string;
  readonly isStoppedDuringSettlement: () => boolean;
  readonly isCaseStoppedOrFrozen: (runId: string) => boolean;
  readonly pendingHandoverByCase?: Map<string, Set<string>>;
  readonly onCaseClosed?: (caseId: string) => void;
  readonly enqueueRunOp: <T>(runId: string, op: () => Promise<T> | T) => Promise<T>;
  readonly trackSignal: (p: Promise<unknown>) => void;
  readonly launchStoredRun: (runId: string) => void;
  readonly onDiagnostic?: SidecarDiagnosticRecorder;
  readonly faultTracker?: UnresolvedSettlementFaultTracker;
  readonly settlementRetryBackoffMs?: number;
}): Promise<void> {
  const {
    req,
    instanceId,
    store,
    drivers,
    signals,
    peerInline,
    outcome,
    recordedStopEvidence,
    stopErrored,
    stopError,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    rawReport,
    fallbackToolEvents,
    fallbackLiveness,
    worktreesDir,
    isStoppedDuringSettlement,
    isCaseStoppedOrFrozen,
    pendingHandoverByCase,
    onCaseClosed,
    enqueueRunOp,
    trackSignal,
    launchStoredRun,
    onDiagnostic,
    faultTracker,
    settlementRetryBackoffMs,
  } = params;

  const summary = truncateText(outcome.summary ?? rawReport, SUMMARY_PREVIEW_LIMIT);
  const preview = truncateText(outcome.preview ?? rawReport ?? outcome.summary, REPORT_PREVIEW_LIMIT);

  let knownInlineParentRunId: string | null = null;
  const guardRes = await executeSettlementWithGuard<{
    readonly settled: SettleAndAdvanceResult;
    readonly pendingHandover: PendingHandoverPlan | null;
    readonly inlineParentRunId: string | null;
  } | null>({
    runId: req.runId,
    caseId: req.caseId,
    segment: req.segment,
    instanceId,
    store,
    signals,
    enqueueRunOp,
    retryBackoffMs: settlementRetryBackoffMs,
    onDiagnostic,
    faultTracker,
    trackSignal,
    get knownInlineParentRunId() {
      return knownInlineParentRunId;
    },
    onInlineChildFallback: (info) => {
      peerInline.notifyInlineChildSettled({
        childRunId: info.childRunId,
        parentRunId: info.parentRunId,
        status: info.status,
        reason: info.reason,
        replyPostId: null,
        fullReportText: '',
      });
    },
    attempt: () => {
      const runDetail = store.queryRunDetail(req.runId, 'internal_gather') as RunDetailView | null;
      if (!runDetail || !isActiveRunStatus(runDetail.status)) return null;
      const caseDetail = store.queryCaseDetailAllPosts(runDetail.caseId, {
        viewer: 'internal_gather',
      });
      if (!caseDetail) return null;

      const handoverSlot: { plan: PendingHandoverPlan | null } = { plan: null };
      let attemptInlineParentRunId: string | null = null;
      const isInlineChildRun = runDetail.input['inlinePeerAsk'] === true;
      if (isInlineChildRun && typeof runDetail.input['parentRunId'] === 'string') {
        attemptInlineParentRunId = runDetail.input['parentRunId'];
        knownInlineParentRunId = attemptInlineParentRunId;
      }

      const resolved = resolveOutcomeSettlement({
        current: runDetail,
        outcome,
        recordedStopEvidence,
        stopErrored,
        stopError,
        artifactPath,
        artifactWriteFailed,
        artifactErrorMsg,
        freezeResult,
        reviewBasis,
        summary,
        preview,
        includeReportPathAlias: true,
        fallbackToolEvents,
        fallbackLiveness,
      });
      const {
        isPreStartBlocked,
        mergedEvidence,
        effectiveStatus,
        effectiveReason,
        refundBudget,
        resultPayload,
      } = resolved;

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

      // 轮内子 Run 结算绝不进入 stoppedDuringSettlement 切案分支；每次重试现读停止态
      const effectiveStoppedDuringSettlement = isInlineChildRun
        ? false
        : isStoppedDuringSettlement() || (effectiveStatus === 'completed' && isCaseStoppedOrFrozen(req.runId));

      const sameAsPrev =
        reviewBasis?.kind === 'frozen' &&
        reviewBasis.comparedToRunId !== undefined &&
        !reviewBasis.hasChanges;

      const deliveryAssessment = assessMultiRunDelivery({
        runDetail,
        tc,
        effectiveStatus,
        effectiveReason,
        reviewBasis,
        sameAsPreviousDelivery: sameAsPrev,
        parsedAction,
        interactionRaw: resultPayload['interaction'],
        hasReport: typeof rawReport === 'string' && rawReport.trim().length > 0,
        stoppedDuringSettlement: effectiveStoppedDuringSettlement,
        isPreStartBlocked,
        isCancelledBeforeSend: resolved.isCancelledBeforeSend,
      });
      if (deliveryAssessment) resultPayload['deliveryAssessment'] = deliveryAssessment;

      const multiPlan = buildMultiSettlementPlan({
        store,
        caseDetail,
        runDetail,
        plan,
        parsedAction,
        reviewBasis,
        deliveryAssessment,
        sameAsPreviousDelivery: sameAsPrev,
        effectiveStatus,
        effectiveReason,
        summary,
        preview,
        artifactPath,
        worktreesDir,
        hasPendingHandover: pendingHandoverByCase
          ? (cid, excludeRunId) => {
              const set = pendingHandoverByCase.get(cid);
              if (!set || set.size === 0) return false;
              for (const id of set) {
                if (id !== excludeRunId) return true;
              }
              return false;
            }
          : undefined,
        // 仅记录本次尝试局部候选，严禁在事务提交前污染共享内存 pendingHandoverByCase
        onPendingHandover: (ho) => {
          handoverSlot.plan = ho;
        },
      });

      const res = store.settleRunAndAdvanceWithSavepoint({
        runId: req.runId,
        instanceId,
        status: effectiveStatus,
        reason: effectiveReason,
        bindingPatch: outcome.bindingPatch,
        result: resultPayload,
        stopEvidence: mergedEvidence,
        stoppedDuringSettlement: effectiveStoppedDuringSettlement,
        preStartBlocked: isPreStartBlocked,
        refundBudget,
        usedReturnHoldAskPostId: multiPlan.usedReturnHoldAskPostId,
        reply: multiPlan.reply,
        delivery: multiPlan.delivery,
        planAdvance: multiPlan.planAdvance,
        injectSavepointError: req.injectSavepointError,
      });

      // 仅在 Store 提交成功返回后的同一同步调用栈内登记 pendingHandoverByCase（早于 enqueueRunOp 让出执行权）
      let committedHandover: PendingHandoverPlan | null = null;
      const candidateHandover = handoverSlot.plan;
      if (
        candidateHandover !== null &&
        !res.idempotentReplay &&
        res.runStatus === 'completed' &&
        res.caseState === 'running'
      ) {
        committedHandover = candidateHandover;
        if (pendingHandoverByCase) {
          let set = pendingHandoverByCase.get(committedHandover.caseId);
          if (!set) {
            set = new Set<string>();
            pendingHandoverByCase.set(committedHandover.caseId, set);
          }
          set.add(committedHandover.fromRunId);
        }
      }

      return {
        settled: res,
        pendingHandover: committedHandover,
        inlineParentRunId: attemptInlineParentRunId,
      };
    },
  });

  if (guardRes.kind !== 'committed') {
    if (!knownInlineParentRunId) {
      peerInline.cleanupParent(req.runId);
    }
    return;
  }

  if (!guardRes.value) {
    return;
  }

  const { settled, pendingHandover, inlineParentRunId } = guardRes.value;

  // 若为轮内 peer-ask 子 Run，立即通知等待者（绝不推进 Case；统一使用最终有效结算状态与原因）
  if (inlineParentRunId) {
    peerInline.notifyInlineChildSettled({
      childRunId: settled.runId,
      parentRunId: inlineParentRunId,
      status: settled.runStatus,
      reason: settled.reason,
      replyPostId: settled.replyPostId,
      fullReportText: rawReport ?? outcome.summary ?? '',
    });
  } else {
    peerInline.cleanupParent(req.runId);
  }

  // handover 停稳后复核与原子移交（紧接前任释放同步执行、含目标驱动 capability 预检；finally 清理 pendingHandover 占位防同侪假判 partial_failure）
  let handoverReservedRunIds: readonly string[] = [];
  let handoverWaited = false;
  if (pendingHandover) {
    const ho: PendingHandoverPlan = pendingHandover;
    try {
      if (settled.runStatus === 'completed' && settled.caseState === 'running') {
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
              const hoCaseDetail = store.queryCaseDetailAllPosts(ho.caseId, { viewer: 'internal_gather' })!;
              // handover 目标驱动能力复核（保留可用性与 worktree 写能力强检；图片按目标实探能力剥离披露，不再整单拒收）
              const wsCfg = hoCaseDetail.config['workspace'] as Record<string, unknown> | undefined;
              const wsMode = typeof wsCfg?.['mode'] === 'string' ? wsCfg['mode'] : undefined;
              const wsRow = ho.workspaceId ? store.queryWorkspace(ho.workspaceId) : null;
              const needsWorktree =
                ho.access === 'write' &&
                (wsMode === 'worktree' || (wsMode === 'reuse' && wsRow?.kind === 'worktree') || wsRow?.kind === 'worktree');
              await assertHandoverTargetCapabilities({
                adapter: ho.toMember.adapter,
                memberId: ho.toMember.id,
                needsWorktree,
                drivers,
              });

              const hoTc: ProtocolTurnContext = {
                stage: ho.stage,
                via: 'handover',
                originRunId: ho.fromRunId,
                ...(ho.cycle !== undefined ? { cycle: ho.cycle } : {}),
                ...(ho.round !== undefined ? { round: ho.round } : {}),
                ...(ho.originSolicitPostId ? { solicitPostId: ho.originSolicitPostId } : {}),
              };
              const hoOriginSolicit = ho.originSolicitPostId
                ? hoCaseDetail.posts.find((p) => p.id === ho.originSolicitPostId)
                : undefined;
              const hoOriginBlind =
                hoOriginSolicit && typeof hoOriginSolicit.payload['independentReview'] === 'boolean'
                  ? hoOriginSolicit.payload['independentReview'] === true
                  : false;
              const hoTriggerPayload = {
                kind: 'handover',
                nextStep: ho.nextStep,
                ...(ho.refs && ho.refs.length > 0 ? { refs: [...ho.refs] } : {}),
                stage: ho.stage,
                independentReview: hoOriginBlind,
                ...(ho.cycle !== undefined ? { cycle: ho.cycle } : {}),
                ...(ho.round !== undefined ? { round: ho.round } : {}),
                ...(ho.originSolicitPostId ? { originSolicitPostId: ho.originSolicitPostId } : {}),
              };
              const hoPrep = prepareReservationSessionAndKeys({
                store,
                caseDetail: hoCaseDetail,
                member: ho.toMember,
                access: ho.access,
                purpose: ho.purpose,
                turnContext: hoTc,
                independentBlind: hoOriginBlind,
                triggerPostPayload: hoTriggerPayload,
                worktreesDir,
                baseInputPayload: {
                  nextStep: ho.nextStep,
                  ...(ho.refs && ho.refs.length > 0 ? { refs: [...ho.refs] } : {}),
                  originMemberId: ho.fromMemberId,
                  ...(ho.originSolicitPostId ? { originSolicitPostId: ho.originSolicitPostId } : {}),
                },
              });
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
                  payload: hoTriggerPayload,
                },
                runs: [
                  {
                    runId: hoPrep.runId,
                    memberId: ho.toMember.id,
                    adapter: ho.toMember.adapter,
                    purpose: ho.purpose,
                    access: ho.access,
                    workspaceId: ho.workspaceId,
                    sessionKey: hoPrep.sessionKey,
                    pendingThreadId: hoPrep.pendingThreadId,
                    memoryKey: hoPrep.memoryKey,
                    inputPayload: hoPrep.inputPayload,
                    initialBinding: hoPrep.initialBinding,
                    turnContext: hoTc,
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
              const exitClass =
                reason === 'blind_review_pending' || reason === 'budget_exhausted'
                  ? 'needs_ruling'
                  : 'fault';
              const curDetail = store.queryCaseDetailAllPosts(ho.caseId, {
                viewer: 'internal_gather',
              });
              const curSolicit = curDetail?.posts.find(
                (p) => p.id === (ho.originSolicitPostId ?? curDetail.currentQ),
              );
              const isCurConsultBlind =
                curSolicit && typeof curSolicit.payload['independentReview'] === 'boolean'
                  ? curSolicit.payload['independentReview'] === true
                  : curDetail?.config['independentReview'] === true;
              const hasActiveSiblings =
                curDetail?.template === 'consult' &&
                !isCurConsultBlind &&
                curDetail.runs.some(
                  (r) =>
                    r.runId !== ho.fromRunId &&
                    r.segment === ho.segment &&
                    isActiveRunStatus(r.status),
                );
              if (hasActiveSiblings) {
                store.recordDeferredPeerFailure({
                  caseId: ho.caseId,
                  segment: ho.segment,
                  solicitPostId: ho.originSolicitPostId,
                  reason,
                  sourceRunId: ho.fromRunId,
                });
              } else {
                transitionBlockedHandover(exitClass, reason);
              }
            }
          }
        }
      }
    } finally {
      if (pendingHandoverByCase) {
        const set = pendingHandoverByCase.get(ho.caseId);
        set?.delete(ho.fromRunId);
        if (set && set.size === 0) pendingHandoverByCase.delete(ho.caseId);
      }
    }
  }

  if (settled.caseState === 'closed') {
    onCaseClosed?.(settled.caseId);
  }

  await emitMultiSettlementSignals(signals, settled, req.segment, trackSignal, onDiagnostic);
  if (handoverWaited) {
    const sig = writeDoneSignalSafe(
      signals,
      `${req.caseId}.s${req.segment}`,
      {
        v: 1,
        runId: req.runId,
        status: 'awaiting_human',
        endedAt: new Date().toISOString(),
      },
      onDiagnostic,
    );
    trackSignal(sig);
  }

  // 拉起 SAVEPOINT 内或 handover 原子预留的后继 Run
  for (const nextRunId of [...settled.reservedRunIds, ...handoverReservedRunIds]) {
    launchStoredRun(nextRunId);
  }
}
