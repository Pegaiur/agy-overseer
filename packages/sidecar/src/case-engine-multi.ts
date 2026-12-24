// packages/sidecar/src/case-engine-multi.ts — CaseEngine 多代理启动、恢复预留、结算推进与停稳后交接编排

import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  isActiveRunStatus,
  type DriverRegistryPort,
  type DriverRunOutcomePort,
  type ProtocolTurnContext,
  type ReviewBasis,
  type SignalsPort,
  type StopEvidence,
  type TerminalRunStatus,
  type WorktreeAttachment,
  type WorktreeFreezeResult,
} from '@ovsr/protocol';
import { isStopEvidenceSettled, normalizeWinPath } from '@ovsr/platform';
import type {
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
import { prepareReservationSessionAndKeys } from './session-wiring.ts';

export {
  buildReserveInputForResumePlan,
  findPreviousEffectiveFrozenDelivery,
} from './case-engine-resume.ts';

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

  // 仅 single 模板恢复时才回溯首个历史 Run input 还原模型/临时策略/会话坐标；多成员严禁跨席借用首条 Run 的 threadId
  const rawMemberObj = (caseDetail.members.find((m) => m['id'] === member.id) ?? {}) as Record<string, unknown>;
  const firstRunDetail =
    caseDetail.template === 'single' &&
    caseDetail.runs.length > 0 &&
    caseDetail.runs[0]!.runId !== runDetail.runId
      ? store.queryRunDetail(caseDetail.runs[0]!.runId, 'internal_gather')
      : runDetail;
  const firstInput = caseDetail.template === 'single' ? (firstRunDetail?.input ?? {}) : {};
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
    ...(ws?.checkoutKey ? { checkoutKey: ws.checkoutKey } : {}),
    ...(runOwnThreadId ? { threadId: runOwnThreadId } : {}),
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
    injectSavepointError: params.injectSavepointError,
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
  readonly worktreesDir?: string;
  readonly stoppedDuringSettlement: boolean;
  readonly isCaseStoppedOrFrozen: (runId: string) => boolean;
  readonly pendingHandoverByCase?: Map<string, Set<string>>;
  readonly onCaseClosed?: (caseId: string) => void;
  readonly enqueueRunOp: <T>(runId: string, op: () => Promise<T> | T) => Promise<T>;
  readonly trackSignal: (p: Promise<unknown>) => void;
  readonly launchStoredRun: (runId: string) => void;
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
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    rawReport,
    worktreesDir,
    stoppedDuringSettlement,
    isCaseStoppedOrFrozen,
    pendingHandoverByCase,
    onCaseClosed,
    enqueueRunOp,
    trackSignal,
    launchStoredRun,
  } = params;

  const summary = truncateText(outcome.summary ?? rawReport, SUMMARY_PREVIEW_LIMIT);
  const preview = truncateText(outcome.preview ?? rawReport ?? outcome.summary, REPORT_PREVIEW_LIMIT);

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

    const isUnstartedBound =
      runDetail.sendState === 'bound' && runDetail.startedAt === null && runDetail.turnId === null;
    const isPreStartBlocked =
      outcome.preStartBlocked === true && (runDetail.sendState === 'none' || isUnstartedBound);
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
      if (freezeResult.beforeImages.length > 0) {
        resultPayload['beforeImages'] = freezeResult.beforeImages;
      }
      if (freezeResult.afterImages.length > 0) {
        resultPayload['afterImages'] = freezeResult.afterImages;
      }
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
      onPendingHandover: (ho) => {
        pendingHandover = ho;
        if (pendingHandoverByCase) {
          let set = pendingHandoverByCase.get(ho.caseId);
          if (!set) {
            set = new Set<string>();
            pendingHandoverByCase.set(ho.caseId, set);
          }
          set.add(ho.fromRunId);
        }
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

  if (!settled) {
    if (pendingHandover && pendingHandoverByCase) {
      const ho = pendingHandover as PendingHandoverPlan;
      const set = pendingHandoverByCase.get(ho.caseId);
      set?.delete(ho.fromRunId);
      if (set && set.size === 0) pendingHandoverByCase.delete(ho.caseId);
    }
    return;
  }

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
              const hoCaseDetail = store.queryCaseDetail(ho.caseId, { viewer: 'internal_gather', limit: 500 })!;
              // handover 目标驱动能力预检（含 worktree/reuse 写能力与 imagePaths 图片能力）
              if (drivers.resolveEffectiveCapabilities) {
                const wsCfg = hoCaseDetail.config['workspace'] as Record<string, unknown> | undefined;
                const wsMode = typeof wsCfg?.['mode'] === 'string' ? wsCfg['mode'] : undefined;
                const wsRow = ho.workspaceId ? store.queryWorkspace(ho.workspaceId) : null;
                const needsWorktree =
                  ho.access === 'write' &&
                  (wsMode === 'worktree' || (wsMode === 'reuse' && wsRow?.kind === 'worktree') || wsRow?.kind === 'worktree');
                const hasImages =
                  Array.isArray(hoCaseDetail.config['imagePaths']) &&
                  (hoCaseDetail.config['imagePaths'] as unknown[]).length > 0;
                const requiredCaps = {
                  ...(needsWorktree ? { supportsWorktree: true as const } : {}),
                  ...(hasImages ? { supportsImages: true as const } : {}),
                };
                if (Object.keys(requiredCaps).length > 0) {
                  const probeRes = drivers.probe ? await drivers.probe(ho.toMember.adapter) : undefined;
                  const eff = drivers.resolveEffectiveCapabilities(ho.toMember.adapter, {
                    ...(probeRes ? { probeResult: probeRes } : {}),
                    required: requiredCaps,
                  });
                  if (!eff.ok) {
                    throw new ContractError(
                      eff.reason === 'driver_unavailable' ? ERROR_CODES.DRIVER_UNAVAILABLE : ERROR_CODES.UNSUPPORTED,
                      `交接目标成员 ${ho.toMember.id} 驱动 ${ho.toMember.adapter} 不满足能力要求：${eff.unsatisfied.join(', ')}`,
                      { reason: eff.reason ?? 'capability_unsupported' },
                    );
                  }
                }
              }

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
              const curDetail = store.queryCaseDetail(ho.caseId, { viewer: 'internal_gather', limit: 200 });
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
