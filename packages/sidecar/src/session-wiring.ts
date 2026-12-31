// packages/sidecar/src/session-wiring.ts — 预留/启动期共享会话归属规划、Codex ephemeral 固化与 Hermes memoryKey 接线

import crypto from 'node:crypto';
import {
  CODEX_ADAPTER_ID,
  parseV6WorkerConfig,
  resolveCodexEphemeralPolicy,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type ProtocolTurnContext,
  type RunAccess,
} from '@ovsr/protocol';
import { resolveHermesMemoryKey } from '@ovsr/platform';
import type { CaseDetailView, PostView, StoreHandle } from '@ovsr/store';
import { resolveRunThreadTitle, type LaunchRunRequest } from './dispatch-parse.ts';
import { planMemberSessionReuse, type SessionReusePlan } from './session-reuse.ts';

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 零磁盘计算 Hermes 逻辑记忆键（独立盲审强制 run 域且绝不继承旧 memoryKey）。 */
export function computeHermesReservationMemoryKey(params: {
  readonly runId: string;
  readonly adapter: string;
  readonly caseId?: string | null;
  readonly memberId?: string | null;
  readonly workerId?: string | null;
  readonly checkoutKey?: string | null;
  readonly projectId?: string | null;
  readonly cwd?: string | null;
  readonly independentBlind: boolean;
  readonly explicitMemoryKey?: string | null;
  readonly runMemoryScope?: string | null;
  readonly memberMemoryScope?: string | null;
  readonly presetMemoryScope?: string | null;
}): { readonly memoryKey: string | null; readonly memoryScope: string | null } {
  if (params.adapter !== 'hermes-acp') {
    return {
      memoryKey: nonEmpty(params.explicitMemoryKey),
      memoryScope: null,
    };
  }
  const resolved = resolveHermesMemoryKey({
    runId: params.runId,
    caseId: params.caseId,
    memberId: params.memberId,
    workerId: params.workerId,
    checkoutKey: params.checkoutKey,
    projectId: params.projectId,
    cwd: params.cwd,
    independentBlind: params.independentBlind,
    runMemoryScope: params.runMemoryScope,
    memberMemoryScope: params.memberMemoryScope,
    presetMemoryScope: params.presetMemoryScope,
    driverDefaultScope: 'case',
  });
  if (params.independentBlind) {
    return { memoryKey: resolved.memoryKey, memoryScope: 'run' };
  }
  return {
    memoryKey: nonEmpty(params.explicitMemoryKey) ?? resolved.memoryKey,
    memoryScope: resolved.memoryScope,
  };
}

/**
 * 预留期计算单个后继 Run 的会话策略、临时标记、资源键与初始绑定：
 * - 不确定最终 cwd 时不比较指纹，不提前写 resumedFromRunId；
 * - 强制隔离轮（盲审 / ask_reply / salon_blind 重试）固化 input.ephemeral:true 且不继承主线程锁；
 * - Hermes 在预留阶段即零磁盘计算逻辑 memoryKey 参与 Store 互斥（独立盲审强制 run 域）。
 */
export function prepareReservationSessionAndKeys(params: {
  readonly store: StoreHandle;
  readonly caseDetail: CaseDetailView;
  readonly plan?: CompiledCasePlan;
  readonly member: CompiledCaseMember;
  readonly access: RunAccess;
  readonly purpose: string;
  readonly turnContext: ProtocolTurnContext;
  readonly independentBlind: boolean;
  readonly explicitReviewRetry?: boolean;
  readonly triggerPostPayload?: Readonly<Record<string, unknown>>;
  readonly baseInputPayload: Readonly<Record<string, unknown>>;
  readonly priorFallbackSessionKey?: string | null;
  readonly priorFallbackMemoryKey?: string | null;
  readonly checkoutKey?: string | null;
  readonly worktreesDir?: string;
  readonly publishingSolicitPostId?: number;
  readonly publishingSelectedRunIds?: ReadonlySet<string>;
}): {
  readonly runId: string;
  readonly workerInstanceId: string | null;
  readonly sessionKey: string | null;
  readonly pendingThreadId: string | null;
  readonly memoryKey: string | null;
  readonly inputPayload: Record<string, unknown>;
  readonly initialBinding?: Readonly<Record<string, unknown>>;
} {
  const { store, caseDetail, member, turnContext, independentBlind } = params;
  const runId = `run-${crypto.randomUUID()}`;
  const isBorrowedPersistentWorker = member.seatKind === 'borrowed';
  const memberWorkerInstanceId = nonEmpty(member.workerInstanceId);

  const syntheticTrigger: PostView | undefined = params.triggerPostPayload
    ? {
        id: 0,
        caseId: caseDetail.caseId,
        segment: caseDetail.segment,
        kind: 'question',
        fromMember: null,
        toMembers: [member.id],
        refPostId: null,
        sourceRunId: null,
        requestId: null,
        payload: {
          ...params.triggerPostPayload,
          ...(params.explicitReviewRetry ? { explicitReviewRetry: true } : {}),
        },
        receipt: null,
        createdAt: '',
      }
    : undefined;

  const mergedInput: Record<string, unknown> = {
    ...params.baseInputPayload,
    ...(params.explicitReviewRetry ? { explicitReviewRetry: true } : {}),
    ...(member.mode === null &&
    !Object.prototype.hasOwnProperty.call(params.baseInputPayload, 'mode')
      ? { mode: null }
      : {}),
    turnContext,
  };
  const isFormalBlind =
    independentBlind &&
    turnContext.via !== 'ask_reply' &&
    (turnContext.stage === 'review' || turnContext.stage === 'consult');
  const memberDeclaredThreadId = nonEmpty(member.threadId);
  // 保留成员级冻结持久/临时意愿到第 2 轮及以后（含建案时声明了初始 member.threadId 的成员与借入持久 Worker，绝不被 Case 级 codexDefaultEphemeral 翻转为临时）
  if (member.adapter === CODEX_ADAPTER_ID && mergedInput['ephemeral'] === undefined) {
    if (isBorrowedPersistentWorker) {
      mergedInput['ephemeral'] = false;
    } else if (member.ephemeralTriState === 'ephemeral') {
      mergedInput['ephemeral'] = true;
    } else if (member.ephemeralTriState === 'persistent' || Boolean(memberDeclaredThreadId)) {
      mergedInput['ephemeral'] = false;
    }
  }
  // 仅正式独立盲审保留 Codex 席位声明供内部审计（外部读脱敏统一剥离且 Priority 1 严禁实际复用）；非盲后继续谈绝不将历史初始 threadId 重新解释为本轮显式覆盖
  if (isFormalBlind && member.adapter === CODEX_ADAPTER_ID) {
    if (mergedInput['threadId'] === undefined && memberDeclaredThreadId !== null) {
      mergedInput['threadId'] = memberDeclaredThreadId;
    }
    if (
      mergedInput['ephemeralTriState'] === undefined &&
      member.ephemeralTriState !== 'unspecified'
    ) {
      mergedInput['ephemeralTriState'] = member.ephemeralTriState;
    }
  }

  // Hermes 预留期零磁盘计算 memoryKey（独立盲审与 ask_reply 均强制 run 域；但仅真实盲审才写 inputPayload.independentBlind=true）
  if (member.adapter === 'hermes-acp') {
    const forceIsolatedMemory = independentBlind || turnContext.via === 'ask_reply';
    const snapsObj = caseDetail.config['memberExecutionSnapshots'];
    const memberSnap =
      snapsObj && typeof snapsObj === 'object' && !Array.isArray(snapsObj)
        ? ((snapsObj as Record<string, unknown>)[member.id] as Record<string, unknown> | undefined)
        : undefined;
    const presetMemoryScope =
      typeof memberSnap?.['memoryScope'] === 'string' ? memberSnap['memoryScope'] : null;
    const rawSeat = caseDetail.members.find(
      (item) => item && typeof item === 'object' && (item as Record<string, unknown>)['id'] === member.id,
    ) as Record<string, unknown> | undefined;
    const seatExplicitMemoryKey = nonEmpty(rawSeat?.['explicitMemoryKey']);
    const rawExplicitCandidate = member.memoryKey ?? params.priorFallbackMemoryKey;
    const nonDerivedExplicitMemKey =
      seatExplicitMemoryKey ??
      (typeof rawExplicitCandidate === 'string' && !rawExplicitCandidate.trim().startsWith('hermes:')
        ? rawExplicitCandidate
        : null);
    const hm = computeHermesReservationMemoryKey({
      runId,
      adapter: member.adapter,
      caseId: caseDetail.caseId,
      memberId: member.id,
      workerId: member.workerId,
      checkoutKey: params.checkoutKey ?? caseDetail.workspaces[0]?.checkoutKey,
      projectId: caseDetail.projectId,
      cwd: caseDetail.projectRoot,
      independentBlind: forceIsolatedMemory,
      explicitMemoryKey: forceIsolatedMemory ? null : nonDerivedExplicitMemKey,
      memberMemoryScope: member.memoryScope,
      presetMemoryScope,
    });
    const isFormalHermesBlind =
      independentBlind &&
      turnContext.via !== 'ask_reply' &&
      (turnContext.stage === 'review' || turnContext.stage === 'consult');
    return {
      runId,
      workerInstanceId: memberWorkerInstanceId,
      sessionKey: forceIsolatedMemory ? null : (member.sessionKey ?? params.priorFallbackSessionKey ?? null),
      pendingThreadId: null,
      memoryKey: hm.memoryKey,
      inputPayload: {
        ...mergedInput,
        ...(hm.memoryScope ? { memoryScope: hm.memoryScope } : {}),
        ...(independentBlind && turnContext.via !== 'ask_reply' ? { independentBlind: true } : {}),
      },
      ...(isFormalHermesBlind ? { initialBinding: { isolatedBlind: true } } : {}),
    };
  }

  // Codex / AGY 预留期会话规划（phase='reserve'，不提前写 resumedFromRunId）
  // 严禁将 members_json 中的初始 member.threadId 透传为每轮 Run 级 explicitThreadId（防止冷启后的第 3/4 轮误判 explicit_thread_override 倒退重入旧线程）
  if (member.adapter === CODEX_ADAPTER_ID || member.adapter === 'agy-acp') {
    const reuse = planMemberSessionReuse({
      phase: 'reserve',
      store,
      caseDetail,
      plan: params.plan,
      runId,
      memberId: member.id,
      adapter: member.adapter,
      access: params.access,
      purpose: params.purpose,
      workerInstanceId: memberWorkerInstanceId,
      slotIndex: member.slotIndex,
      isBorrowedPersistentWorker,
      model: member.model,
      thoughtLevel: member.thoughtLevel,
      mode: member.mode,
      worktreesDir: params.worktreesDir,
      runInput: mergedInput,
      triggerPost: syntheticTrigger,
      explicitThreadId: nonEmpty(mergedInput['threadId']),
      currentTurnContext: turnContext,
      publishingSolicitPostId: params.publishingSolicitPostId,
      publishingSelectedRunIds: params.publishingSelectedRunIds,
    });

    if (reuse.ephemeral && member.adapter === CODEX_ADAPTER_ID) {
      mergedInput['ephemeral'] = true;
    }

    const initialBinding: Record<string, unknown> = {};
    if (reuse.mode === 'ephemeral') {
      initialBinding['sessionMode'] = 'ephemeral';
      const ephReason = nonEmpty(reuse.sessionMeta?.['ephemeralReason']);
      if (ephReason) initialBinding['ephemeralReason'] = ephReason;
      if (reuse.sessionMeta?.['isolatedBlind'] === true) initialBinding['isolatedBlind'] = true;
    } else if (reuse.mode === 'resume' || reuse.mode === 'seed') {
      initialBinding['sessionMode'] = 'persistent';
      if (reuse.pendingThreadId) initialBinding['pendingThreadId'] = reuse.pendingThreadId;
      if (reuse.sessionResetReason) initialBinding['sessionResetReason'] = reuse.sessionResetReason;
    } else if (reuse.sessionMeta?.['isolatedBlind'] === true) {
      initialBinding['isolatedBlind'] = true;
    }

    return {
      runId,
      workerInstanceId: memberWorkerInstanceId,
      sessionKey: reuse.sessionKey,
      pendingThreadId: reuse.pendingThreadId,
      memoryKey: member.memoryKey ?? params.priorFallbackMemoryKey ?? null,
      inputPayload: mergedInput,
      ...(Object.keys(initialBinding).length > 0 ? { initialBinding } : {}),
    };
  }

  return {
    runId,
    workerInstanceId: memberWorkerInstanceId,
    sessionKey: member.sessionKey ?? params.priorFallbackSessionKey ?? null,
    pendingThreadId: null,
    memoryKey: member.memoryKey ?? params.priorFallbackMemoryKey ?? null,
    inputPayload: mergedInput,
  };
}

/**
 * 启动期（最终 cwd 已就绪）重算 6 字段指纹与会话归属计划，并经 Store.reserveKeys 原子更新锁键与绑定。
 */
export function applyLaunchTimeSessionPlan(params: {
  readonly req: LaunchRunRequest;
  readonly finalCwd: string;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly worktreesDir?: string;
}): {
  readonly effectiveReq: LaunchRunRequest;
  readonly sessionPlan: SessionReusePlan | null;
} {
  const { req, finalCwd, instanceId, store, worktreesDir } = params;
  const runDetail = store.queryRunDetail(req.runId, 'internal_gather');
  if (!runDetail) return { effectiveReq: req, sessionPlan: null };
  const caseDetail = store.queryCaseDetailAllPosts(req.caseId, { viewer: 'internal_gather' });
  if (!caseDetail) return { effectiveReq: req, sessionPlan: null };

  const triggerPost =
    runDetail.triggerPostId !== null
      ? caseDetail.posts.find((p) => p.id === runDetail.triggerPostId)
      : undefined;

  // 若未启用标准三驱动（如 Wave 1/2/3 的 fake 驱动），保持原请求不变
  if (req.adapter !== CODEX_ADAPTER_ID && req.adapter !== 'agy-acp' && req.adapter !== 'hermes-acp') {
    return { effectiveReq: req, sessionPlan: null };
  }

  // 普通 single 模板的 AGY 保留原样兼容历史单发；V6 持久/续问 Worker 纳入自动复用规划
  const v6Worker = parseV6WorkerConfig(caseDetail.config['v6']);
  const isV6WorkerPersistentAuto =
    v6Worker !== null && (v6Worker.keep === true || req.segment > 1);
  if (
    req.adapter === 'agy-acp' &&
    caseDetail.template === 'single' &&
    !isV6WorkerPersistentAuto
  ) {
    return { effectiveReq: req, sessionPlan: null };
  }

  const rawMember = caseDetail.members.find((m) => m['id'] === req.memberId);
  const resolvedWorkerInstanceId =
    nonEmpty(req.workerInstanceId) ??
    nonEmpty(runDetail.execution['workerInstanceId']) ??
    nonEmpty(rawMember?.['workerInstanceId']) ??
    (v6Worker ? caseDetail.caseId : null);
  const resolvedSlotIndex =
    typeof req.memberSlot === 'number' && Number.isSafeInteger(req.memberSlot) && req.memberSlot >= 1
      ? req.memberSlot
      : typeof rawMember?.['slotIndex'] === 'number' &&
          Number.isSafeInteger(rawMember['slotIndex']) &&
          (rawMember['slotIndex'] as number) >= 1
        ? (rawMember['slotIndex'] as number)
        : undefined;
  const isBorrowedPersistentWorker =
    rawMember?.['seatKind'] === 'borrowed' && resolvedWorkerInstanceId !== null;

  const sessionPlan = planMemberSessionReuse({
    phase: 'launch',
    store,
    caseDetail,
    runId: req.runId,
    memberId: req.memberId,
    adapter: req.adapter,
    access: req.access,
    purpose: req.purpose,
    workerInstanceId: resolvedWorkerInstanceId,
    slotIndex: resolvedSlotIndex,
    isBorrowedPersistentWorker,
    model: req.model ?? nonEmpty(runDetail.execution['model']),
    thoughtLevel:
      req.thoughtLevel ??
      nonEmpty(runDetail.execution['thoughtLevel']) ??
      nonEmpty(runDetail.execution['effort']),
    // 严格保留显式 null（来自 req.mode），绝不把升级前旧快照 execution.mode === null 误判为 null
    mode:
      req.mode !== undefined
        ? req.mode
        : (nonEmpty(runDetail.execution['mode']) ?? undefined),
    cwd: finalCwd,
    worktreesDir,
    runInput: runDetail.input,
    triggerPost,
    explicitThreadId:
      v6Worker !== null || isBorrowedPersistentWorker
        ? nonEmpty(runDetail.input['threadId'])
        : (req.threadId ?? nonEmpty(runDetail.input['threadId'])),
  });

  // 原子更新 reserveKeys + 绑定元数据（冷启清除残留 pendingThreadId 与续链关系；resume 清除旧 sessionResetReason）
  const bindingPatch: Record<string, unknown> = {};
  if (sessionPlan.sessionMeta) {
    Object.assign(bindingPatch, sessionPlan.sessionMeta);
  }
  if (sessionPlan.mode !== 'resume') {
    bindingPatch['resumedFromRunId'] = null;
  } else {
    bindingPatch['sessionResetReason'] = null;
  }
  if (sessionPlan.sessionResetReason) {
    bindingPatch['sessionResetReason'] = sessionPlan.sessionResetReason;
  }

  store.reserveKeys({
    runId: req.runId,
    instanceId,
    sessionKey: sessionPlan.sessionKey,
    replaceSessionKey: true,
    memoryKey: req.memoryKey ?? runDetail.memoryKey ?? undefined,
    pendingThreadId: sessionPlan.pendingThreadId,
    ...(resolvedWorkerInstanceId ? { workerInstanceId: resolvedWorkerInstanceId } : {}),
    ...(Object.keys(bindingPatch).length > 0 ? { bindingPatch } : {}),
  });

  const expectedBlindTitle =
    req.adapter === CODEX_ADAPTER_ID &&
    sessionPlan.mode === 'resume' &&
    sessionPlan.refreshBlindTitle === true &&
    req.threadTitleKind !== 'blind_placeholder'
      ? resolveRunThreadTitle({
          caseId: caseDetail.caseId,
          template: caseDetail.template,
          memberId: req.memberId,
          isBlindTurn: true,
        })
      : undefined;

  const effectiveKeepSessionDir =
    req.adapter === CODEX_ADAPTER_ID
      ? false
      : sessionPlan.keepSessionDir;
  // 临时隔离回合（keepSessionDir !== true 或 mode === 'ephemeral'）严禁回落 req.memberSlot，防止 AGY 驱动推导出持久目录
  const effectiveMemberSlot =
    effectiveKeepSessionDir && sessionPlan.mode !== 'ephemeral'
      ? sessionPlan.memberSlot
      : undefined;

  const isPersistentSingleRestart = isV6WorkerPersistentAuto && req.segment > 1;
  const effectiveReq: LaunchRunRequest = {
    ...req,
    ...(resolvedWorkerInstanceId ? { workerInstanceId: resolvedWorkerInstanceId } : {}),
    expectedBlindTitle,
    ephemeral: sessionPlan.ephemeral,
    ephemeralTriState: sessionPlan.ephemeral ? 'ephemeral' : req.ephemeralTriState,
    sessionKey: sessionPlan.sessionKey ?? undefined,
    threadId: sessionPlan.threadId,
    expectedLastTurnId: sessionPlan.expectedLastTurnId,
    resumeSessionId:
      sessionPlan.mode === 'resume'
        ? sessionPlan.resumeSessionId
        : req.adapter === 'agy-acp' &&
            (caseDetail.template !== 'single' || isPersistentSingleRestart)
          ? undefined
          : req.resumeSessionId,
    sessionId:
      req.adapter === 'agy-acp' &&
        (caseDetail.template !== 'single' || isPersistentSingleRestart)
        ? undefined
        : req.sessionId,
    sessionDir: sessionPlan.sessionDir ?? undefined,
    keepSessionDir: effectiveKeepSessionDir,
    memberSlot: effectiveMemberSlot,
    sessionMeta: sessionPlan.sessionMeta,
    contextMode: sessionPlan.contextMode,
    resumedFromRunId: sessionPlan.resumedFromRunId,
    ...(sessionPlan.sessionResetReason ? { sessionResetReason: sessionPlan.sessionResetReason } : {}),
  };

  return { effectiveReq, sessionPlan };
}

/** 判定新建 Case 初始成员在 Codex 策略下是否立即生效为临时轮（供 Store 固化 input.ephemeral:true）。 */
export function evaluateInitialCodexEphemeral(params: {
  readonly adapter: string;
  readonly template: CompiledCasePlan['template'];
  readonly keep?: boolean;
  readonly stage: string;
  readonly independentReview: boolean;
  readonly memberEphemeral?: boolean;
  readonly memberThreadId?: string;
  readonly caseEphemeral?: boolean;
  readonly caseThreadId?: string;
  readonly codexDefaultEphemeral: boolean;
}): boolean {
  const res = resolveCodexEphemeralPolicy({
    adapter: params.adapter,
    template: params.template,
    stage: params.stage,
    independentReview: params.independentReview,
    runInput: {
      ephemeral: params.memberEphemeral,
      threadId: params.memberThreadId,
    },
    caseConfig: {
      ephemeral: params.caseEphemeral,
      threadId: params.caseThreadId,
      codexDefaultEphemeral: params.codexDefaultEphemeral,
      independentReview: params.independentReview,
      ...(params.keep ? { keep: true } : {}),
    },
  });
  return res.isCodex && res.ephemeral;
}
