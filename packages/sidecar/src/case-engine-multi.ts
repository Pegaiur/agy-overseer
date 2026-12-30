// packages/sidecar/src/case-engine-multi.ts — CaseEngine 多代理启动、结算推进与轮内子 Run 回调编排

import {
  isActiveRunStatus,
  type DriverRegistryPort,
  type DriverRunOutcomePort,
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
} from './case-advance.ts';
import {
  buildInlinePeerFilteredTurnSpec,
  compileStoredRunTurnSpec,
  resolveRunDeadlineAt,
  resolveStoredRunLaunchOverrides,
  resolveStoredRunLaunchWorkspace,
} from './case-launch-context.ts';
import {
  deriveFallbackProjectName,
  resolveRunThreadTitle,
  type LaunchRunRequest,
} from './dispatch-parse.ts';
import { buildSettlementSignalTasks } from './engine-helpers.ts';
import type { SidecarDiagnosticRecorder } from './diagnostics-ring.ts';
import {
  resolveOutcomeSettlement,
  resolveSettlementPreviews,
} from './settlement-diagnostics.ts';
import {
  executeSettlementWithGuard,
  type UnresolvedSettlementFaultTracker,
} from './settlement-guard.ts';
import type { PeerInlineHub } from './peer-inline.ts';

export {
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
  const { cwd, cwdRel, worktree, reuseWorktree, expectedLockedCheckout, isolatedReadOnlyGuard } = launchWs;

  // 统一消费 @ovsr/protocol 单源 CompiledTurnSpec 判定盲审隔离与独立会话边界
  const turnSpec = compileStoredRunTurnSpec({
    caseDetail,
    runDetail,
    plan,
    member,
    turnContext: tc,
    isInlineChild,
  });
  const forceIndependentSession = turnSpec.forceIndependentSession;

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

  const inlineTurnSpec = buildInlinePeerFilteredTurnSpec(plan, turnSpec);
  const peerPrep = isInlineChild
    ? { inlinePeerActive: false, allowedTargets: [] as readonly string[] }
    : peerInline.prepareForParentRun({
        parentRunId: runDetail.runId,
        caseId: caseDetail.caseId,
        segment: runDetail.segment,
        plan,
        member,
        turnContext: tc,
        turnSpec: inlineTurnSpec,
        workspaceId: runDetail.workspaceId,
        deadlineAt,
      });

  const ov = resolveStoredRunLaunchOverrides({
    caseDetail,
    runDetail,
    member,
    rawMemberObj,
    firstRunInput: firstRunInputRaw,
    turnSpec,
    isInlineChild,
  });
  const isBlindTurn = turnSpec.blindIsolated || runDetail.input['independentBlind'] === true;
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
    brief: ov.effectiveBrief,
    ephemeralTriState: ov.ephemeralTriState,
    cwd,
    cwdRel,
    sessionKey: runDetail.sessionKey ?? undefined,
    memoryKey: runDetail.memoryKey ?? undefined,
    ...(ov.workerId ? { workerId: ov.workerId } : {}),
    ...(ov.v6Identity.workerInstanceId ? { workerInstanceId: ov.v6Identity.workerInstanceId } : {}),
    ...(ov.effectiveMemberSlot !== undefined ? { memberSlot: ov.effectiveMemberSlot } : {}),
    ...(ov.memoryScope !== undefined ? { memoryScope: ov.memoryScope } : {}),
    ...(ov.hermesHome ? { hermesHome: ov.hermesHome } : {}),
    ...(runDetail.input['independentBlind'] === true || forceIndependentSession
      ? { independentBlind: true }
      : {}),
    ...(launchWs.checkoutKey ? { checkoutKey: launchWs.checkoutKey } : {}),
    ...(ov.threadId ? { threadId: ov.threadId } : {}),
    ...(fallbackProjectName ? { fallbackProjectName } : {}),
    ...(threadTitle ? { threadTitle } : {}),
    ...(isBlindTurn ? { threadTitleKind: 'blind_placeholder' as const } : {}),
    ...(typeof runDetail.input['ephemeral'] === 'boolean'
      ? { ephemeral: runDetail.input['ephemeral'] as boolean }
      : {}),
    entryPaths: plan.entryPaths,
    imagePaths: plan.imagePaths,
    scope: plan.scope,
    ...(ov.sourceRunId ? { sourceRunId: ov.sourceRunId } : {}),
    ...(ov.sourceMode ? { sourceMode: ov.sourceMode } : {}),
    worktree,
    reuseWorktree,
    expectedLockedCheckout,
    ...(isolatedReadOnlyGuard ? { isolatedReadOnlyGuard } : {}),
    resumeSessionId: ov.resumeSessionId,
    sessionId: ov.sessionId,
    ...(ov.keepSessionDir !== undefined ? { keepSessionDir: ov.keepSessionDir } : {}),
    model: ov.model,
    thoughtLevel: ov.thoughtLevel,
    mode: ov.mode,
    ...(typeof runDetail.input['directivePostId'] === 'number' &&
    Number.isSafeInteger(runDetail.input['directivePostId']) &&
    runDetail.input['directivePostId'] >= 1
      ? { directivePostId: runDetail.input['directivePostId'] as number }
      : {}),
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
 * 多代理 Run 终态结算与推进编排（单外层事务 + SAVEPOINT + 轮内子 Run 回调）。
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
    onCaseClosed,
    enqueueRunOp,
    trackSignal,
    launchStoredRun,
    onDiagnostic,
    faultTracker,
    settlementRetryBackoffMs,
  } = params;

  const { summary, preview } = resolveSettlementPreviews({
    summary: outcome.summary,
    preview: outcome.preview,
    rawReport,
  });

  let knownInlineParentRunId: string | null = null;
  const guardRes = await executeSettlementWithGuard<{
    readonly settled: SettleAndAdvanceResult;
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

      return {
        settled: res,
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

  const { settled, inlineParentRunId } = guardRes.value;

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

  if (settled.caseState === 'closed') {
    onCaseClosed?.(settled.caseId);
  }

  // 先同步发起并跟踪旧 Run 信号写入，再立刻拉起后继 Run，避免旧 .done 慢写盘阻塞后继启动
  const signalPromise = emitMultiSettlementSignals(
    signals,
    settled,
    req.segment,
    trackSignal,
    onDiagnostic,
  );

  // 拉起 SAVEPOINT 内原子预留的后继 Run；若同步抛错仍排空 signalPromise 并抑制次级拒绝，不掩盖主错误
  try {
    for (const nextRunId of settled.reservedRunIds) {
      launchStoredRun(nextRunId);
    }
  } catch (err) {
    await signalPromise.catch(() => undefined);
    throw err;
  }

  await signalPromise;
}
