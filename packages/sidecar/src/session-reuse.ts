// packages/sidecar/src/session-reuse.ts — 共享会话归属规划器（6 字段指纹、Codex/AGY 续聊、资源键与跨轮 delta 连续链收集）

import fs from 'node:fs';
import {
  CODEX_ADAPTER_ID, ContractError, ERROR_CODES, compileRunTurnSpec, isActiveRunStatus,
  resolveRunResumeKind,
  type CompiledCasePlan, type ProtocolTurnContext, type RunAccess,
} from '@ovsr/protocol';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import {
  CODEX_THREAD_KEY_PREFIX, normalizeSessionResourceKey,
  type CaseDetailView, type PostView, type RunDetailView, type StoreHandle,
} from '@ovsr/store';
import {
  checkPriorObservedPolicyDrift,
  checkSalonBlindRunUnlock,
  extractPriorRunFingerprint,
  isMemberEligibleForCaseThread,
  isRunExcludedFromPersistentHistory,
  nonEmpty,
  resolveNormalizedStageAndVia,
} from './session-reuse-helpers.ts';
import {
  collectWorkerAwareDeltaChain,
  computeAgyPersistentTarget,
  loadRunHistoryForReuse,
  resolveExplicitThreadOverrideForSession,
  resolveSeatIdentityForSession,
} from './session-reuse-worker.ts';

export interface SessionFingerprint {
  readonly adapter: string;
  readonly model: string | null;
  readonly thoughtLevel: string | null;
  readonly mode: string;
  readonly access: RunAccess;
  readonly cwdFolded: string;
}

export type SessionReuseMode =
  | 'ephemeral'
  | 'persistent_manual'
  | 'fresh'
  | 'seed'
  | 'resume';

export interface SessionReusePlan {
  readonly mode: SessionReuseMode;
  readonly ephemeral: boolean;
  readonly contextMode: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly refreshBlindTitle?: boolean;
  readonly threadId?: string;
  readonly expectedLastTurnId?: string;
  readonly resumeSessionId?: string;
  readonly sessionDir: string | null;
  readonly keepSessionDir: boolean;
  readonly memberSlot?: number;
  readonly sessionKey: string | null;
  readonly pendingThreadId: string | null;
  readonly sessionResetReason?: string;
  readonly sessionMeta: Readonly<Record<string, unknown>> | null;
  readonly fingerprint?: SessionFingerprint;
}

export interface ResumeDeltaChain {
  readonly chainRunIds: ReadonlySet<string>;
  readonly seenReplyPostIds: ReadonlySet<number>;
  readonly deliveredDirectivePostIds: ReadonlySet<number>;
  readonly deliveredSourceKeys: ReadonlySet<string>;
  readonly deliveredImagePaths: ReadonlySet<string>;
  readonly previouslyDeliveredEntryPaths?: readonly string[];
  readonly previouslyDeliveredOmittedImagePaths?: readonly string[];
  readonly hasDeliveredPeerGuide: boolean;
  readonly hasDeliveredBriefForCurrentCase: boolean;
}

export function buildSessionFingerprint(params: {
  readonly adapter: string;
  readonly model?: string | null;
  readonly thoughtLevel?: string | null;
  readonly mode?: string | null;
  readonly access: RunAccess;
  readonly cwd: string;
}): SessionFingerprint {
  const cleanCwd = nonEmpty(params.cwd);
  if (!cleanCwd) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '计算会话指纹时 cwd 不能为空。');
  }
  return Object.freeze({
    adapter: params.adapter,
    model: nonEmpty(params.model),
    thoughtLevel: nonEmpty(params.thoughtLevel),
    mode: nonEmpty(params.mode) ?? 'auto',
    access: params.access,
    cwdFolded: foldPathKey(realpathSafe(cleanCwd)),
  });
}

export function fingerprintsEqual(a: SessionFingerprint, b: SessionFingerprint): boolean {
  return (
    a.adapter === b.adapter &&
    a.model === b.model &&
    a.thoughtLevel === b.thoughtLevel &&
    ((a.adapter === CODEX_ADAPTER_ID && b.adapter === CODEX_ADAPTER_ID) || a.mode === b.mode) &&
    a.access === b.access &&
    a.cwdFolded === b.cwdFolded
  );
}

export interface PlanMemberSessionReuseInput {
  readonly phase: 'reserve' | 'launch';
  readonly store: StoreHandle;
  readonly caseDetail: CaseDetailView;
  readonly plan?: CompiledCasePlan;
  readonly runId: string;
  readonly memberId: string;
  readonly adapter: string;
  readonly access: RunAccess;
  readonly purpose: string;
  /** V6 独立或借入持久 Worker 实例 ID（wrk-<uuid>）。 */
  readonly workerInstanceId?: string | null;
  /** V6 房间内联席不可变物理槽位号（1, 2, ...）。 */
  readonly slotIndex?: number;
  /** V6 借入持久 Worker 席位标志。 */
  readonly isBorrowedPersistentWorker?: boolean;
  readonly model?: string | null;
  readonly thoughtLevel?: string | null;
  readonly mode?: string | null;
  readonly cwd?: string;
  readonly worktreesDir?: string;
  readonly runInput: Readonly<Record<string, unknown>>;
  readonly triggerPost?: PostView;
  readonly explicitThreadId?: string | null;
  readonly currentTurnContext?: ProtocolTurnContext;
  /** 同事务正在齐卷发布的盲审 solicitPostId，仅解锁精确匹配该 triggerPostId 且被广播选中的盲写锚点。 */
  readonly publishingSolicitPostId?: number;
  /** 同事务正在齐卷发布的广播所选中的来源 Run ID 集合（防被临时重跑替代的旧 seed 解锁复用）。 */
  readonly publishingSelectedRunIds?: ReadonlySet<string>;
}

/**
 * 共享会话归属规划器（严格落实 w4-contracts.md §三）：
 * - agy-acp 与 codex-gpt 开启自动复用；hermes-acp 返回 adapter_not_enabled；single 永不自动复用；
 * - 严格按同成员最新持久 Run 判定，活跃或未释放 unknown 报 BUSY，已释放 unknown 落 prior_unknown 禁越过复用；
 * - 6 字段精确指纹比对 + salon_blind 精确 refPostId 广播解锁 + 资源键规范化与 AGY 冻结槽位目录归属。
 */
export function planMemberSessionReuse(
  input: PlanMemberSessionReuseInput,
): SessionReusePlan {
  const { store, caseDetail, runId, memberId, adapter, access } = input;
  const template = caseDetail.template;
  const { stage, via } = resolveNormalizedStageAndVia({
    runInput: input.runInput,
    triggerPost: input.triggerPost,
    template,
    purpose: input.purpose,
  });

  const rosterMembers = caseDetail.members;
  const memberIndex = rosterMembers.findIndex((m) => m['id'] === memberId);
  const seatIdentity = resolveSeatIdentityForSession({
    caseDetail,
    memberId,
    workerInstanceId: input.workerInstanceId,
    slotIndex: input.slotIndex,
    isBorrowedPersistentWorker: input.isBorrowedPersistentWorker,
  });
  const memberSlot = seatIdentity.memberSlot;
  const workerInstanceId = seatIdentity.workerInstanceId;
  const isV6Worker = seatIdentity.isV6Worker;
  const isV6WorkerPersistentAuto =
    isV6Worker && (seatIdentity.v6Keep || caseDetail.segment > 1);
  const isBorrowedPersistentWorker = seatIdentity.isBorrowedPersistentWorker;
  const explicitTurnSessionKey = normalizeSessionResourceKey(
    nonEmpty(input.runInput['sessionKey']) ??
      (input.triggerPost?.kind === 'control' && input.triggerPost.payload['action'] === 'dispatch'
        ? nonEmpty(input.triggerPost.payload['sessionKey'])
        : null),
    adapter,
  );
  const explicitStartSessionKey =
    explicitTurnSessionKey ??
    store.extractExplicitMemberSessionKey(
      caseDetail.caseId,
      memberId,
      memberIndex,
      rosterMembers.length,
      adapter,
      runId,
    );

  // 加载同成员或同 Worker 跨房全部 Run 明细并按 (createdAt ASC, id ASC) 排序
  const memberRuns: readonly RunDetailView[] = loadRunHistoryForReuse({
    store,
    caseDetail,
    memberId,
    workerInstanceId,
  });

  const persistentHistory = memberRuns.filter(
    (r) => !isRunExcludedFromPersistentHistory(r, runId, { workerInstanceId }),
  );

  const caseConfig = caseDetail.config;
  const rawMemberObj = rosterMembers.find((m) => m['id'] === memberId);
  const explicitRunThread = resolveExplicitThreadOverrideForSession({
    phase: input.phase,
    isV6Worker,
    isBorrowedPersistentWorker,
    hasPriorPersistentHistory: persistentHistory.length > 0,
    explicitThreadId: input.explicitThreadId,
    runInput: input.runInput,
  });
  const memberConfigThread = nonEmpty(rawMemberObj?.['threadId']);
  const caseThreadId =
    (isV6Worker || isBorrowedPersistentWorker) && persistentHistory.length > 0
      ? null
      : nonEmpty(caseConfig['threadId']);
  const resolvedRunEphemeral: boolean | null =
    typeof input.runInput['ephemeral'] === 'boolean'
      ? (input.runInput['ephemeral'] as boolean)
      : input.runInput['ephemeralTriState'] === 'ephemeral'
        ? true
        : input.runInput['ephemeralTriState'] === 'persistent'
          ? false
          : typeof rawMemberObj?.['ephemeral'] === 'boolean'
            ? (rawMemberObj['ephemeral'] as boolean)
            : rawMemberObj?.['ephemeralTriState'] === 'ephemeral'
              ? true
              : rawMemberObj?.['ephemeralTriState'] === 'persistent'
                ? false
                : null;

  // 1. Codex ephemeral 三态策略判定（ask_return / handover 等派生帖若未显式写 independentReview，按 originSolicitPostId / turnContext.solicitPostId 回溯原征询帖）
  const runTcObj =
    input.runInput['turnContext'] && typeof input.runInput['turnContext'] === 'object'
      ? (input.runInput['turnContext'] as Record<string, unknown>)
      : undefined;
  const originSolicitRef =
    stage === 'consult'
      ? (typeof input.triggerPost?.payload['originSolicitPostId'] === 'number'
          ? (input.triggerPost.payload['originSolicitPostId'] as number)
          : typeof input.runInput['originSolicitPostId'] === 'number'
            ? (input.runInput['originSolicitPostId'] as number)
            : typeof runTcObj?.['solicitPostId'] === 'number'
              ? (runTcObj['solicitPostId'] as number)
              : undefined)
      : undefined;
  const originSolicitPost =
    typeof input.triggerPost?.payload['independentReview'] === 'boolean' || !originSolicitRef
      ? undefined
      : input.caseDetail.posts.find((p) => p.id === originSolicitRef);
  const triggerIndependentReview =
    typeof input.triggerPost?.payload['independentReview'] === 'boolean'
      ? (input.triggerPost.payload['independentReview'] as boolean)
      : typeof originSolicitPost?.payload['independentReview'] === 'boolean'
        ? (originSolicitPost.payload['independentReview'] as boolean)
        : undefined;
  // 1. 统一经 @ovsr/protocol 单源 CompiledTurnSpec 计算会话寿命（内部复用 codex-policy.ts 权威判定）
  const reviewers =
    input.plan?.reviewers ??
    (template === 'review_loop'
      ? rosterMembers
          .filter((m) => m['role'] === 'reviewer' && m['access'] === 'read')
          .map((m) => String(m['id'] ?? ''))
          .filter(Boolean)
      : undefined);
  const historyScope =
    input.runInput['historyScope'] === 'self_only' ? ('self_only' as const) : undefined;
  const isSelfOnly = historyScope === 'self_only';
  const failClosedSelfOnly = (reason: string, message: string): never => {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, message, {
      reason: 'self_only_seed_chain_broken',
      details: { memberId, resetReason: reason },
    });
  };
  const retention = caseConfig['retention'] === 'standby' ? ('standby' as const) : ('close' as const);
  const turnSpec = compileRunTurnSpec({
    plan: input.plan,
    template,
    retention,
    independentReview: caseConfig['independentReview'] === true,
    reviewers: reviewers && reviewers.length > 0 ? reviewers : undefined,
    memberId,
    adapter,
    access,
    turnContext: input.currentTurnContext,
    rawStage: stage,
    rawVia: via,
    purpose: input.purpose,
    isInlineChild: input.runInput['inlinePeerAsk'] === true,
    resumeKind: resolveRunResumeKind(input.runInput),
    solicitIndependentReview: triggerIndependentReview,
    runIndependentBlind:
      typeof input.runInput['independentBlind'] === 'boolean'
        ? (input.runInput['independentBlind'] as boolean)
        : undefined,
    explicitReviewRetry:
      input.runInput['explicitReviewRetry'] === true ||
      input.triggerPost?.payload['explicitReviewRetry'] === true,
    runEphemeral: resolvedRunEphemeral,
    runThreadId: explicitRunThread ?? (persistentHistory.length === 0 ? memberConfigThread : null),
    caseEphemeral:
      typeof caseConfig['ephemeral'] === 'boolean'
        ? (caseConfig['ephemeral'] as boolean)
        : null,
    caseThreadId,
    codexDefaultEphemeral:
      typeof caseConfig['codexDefaultEphemeral'] === 'boolean'
        ? (caseConfig['codexDefaultEphemeral'] as boolean)
        : null,
    hasPriorPersistentHistory: persistentHistory.length > 0,
    triggerPost: input.triggerPost
      ? {
          kind: input.triggerPost.kind,
          payload: input.triggerPost.payload,
        }
      : null,
    ...(isBorrowedPersistentWorker ? { isBorrowedPersistentWorker: true } : {}),
    ...(isV6WorkerPersistentAuto ? { v6Keep: true } : {}),
    ...(historyScope ? { historyScope } : {}),
  });
  const codexPolicy = turnSpec.codexPolicy;

  // 2. 临时轮（含 Codex 策略命中、强制隔离盲审与 ask_reply）：不继承主线程或主会话目录锁
  if (codexPolicy?.isCodex && turnSpec.sessionLifespan === 'ephemeral') {
    const keepExplicitKey = !codexPolicy.forcedIsolated && via !== 'ask_reply';
    return {
      mode: 'ephemeral',
      ephemeral: true,
      contextMode: 'full',
      sessionDir: null,
      keepSessionDir: false,
      sessionKey: keepExplicitKey ? explicitStartSessionKey : null,
      pendingThreadId: null,
      sessionResetReason: codexPolicy.reason,
      sessionMeta: { sessionMode: 'ephemeral', ephemeralReason: codexPolicy.reason },
    };
  }

  // 非 Codex 强制隔离轮（ask_reply / review / 独立盲咨 / salon_blind 显式重试）：不继承主会话目录与显式 sessionKey 锁
  const nonCodexForcedIsolated =
    adapter !== CODEX_ADAPTER_ID &&
    template !== 'single' &&
    turnSpec.sessionLifespan === 'ephemeral';
  if (adapter === 'agy-acp' && nonCodexForcedIsolated) {
    return {
      mode: 'ephemeral',
      ephemeral: true,
      contextMode: 'full',
      sessionDir: null,
      keepSessionDir: false,
      sessionKey: null,
      pendingThreadId: null,
      sessionResetReason: via === 'ask_reply' ? 'forced_ask_reply' : 'forced_isolated_turn',
      sessionMeta: { sessionMode: 'ephemeral' },
    };
  }

  // 3. 普通 single 模板永不自动复用（持久 Codex 单发为 persistent_manual）；single + retention:'standby' 与 V6 持久/续问 Worker 纳入自动复用
  if (template === 'single' && retention !== 'standby' && !isV6WorkerPersistentAuto) {
    if (adapter === CODEX_ADAPTER_ID) {
      const manualThreadId = explicitRunThread ?? caseThreadId ?? undefined;
      const derivedKey = manualThreadId
        ? `${CODEX_THREAD_KEY_PREFIX}${manualThreadId}`
        : null;
      return {
        mode: 'persistent_manual',
        ephemeral: false,
        contextMode: 'full',
        ...(manualThreadId ? { threadId: manualThreadId } : {}),
        sessionDir: null,
        keepSessionDir: false,
        sessionKey: explicitStartSessionKey ?? derivedKey,
        pendingThreadId: manualThreadId ?? null,
        sessionMeta: null,
      };
    }
    return {
      mode: 'fresh',
      ephemeral: false,
      contextMode: 'full',
      sessionDir: null,
      keepSessionDir: false,
      sessionKey: explicitStartSessionKey,
      pendingThreadId: null,
      sessionMeta: null,
    };
  }

  // 4. 仅 agy-acp 与 codex-gpt 开启多代理自动复用；hermes-acp 明确返回 adapter_not_enabled（强制隔离轮不继承 sessionKey）
  if (adapter !== CODEX_ADAPTER_ID && adapter !== 'agy-acp') {
    if (isSelfOnly) {
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        `成员 ${memberId} 的驱动 ${adapter} 不支持自动会话复用，拒绝 self_only 增量复核。`,
        { reason: 'self_only_adapter_unsupported', details: { memberId, adapter } },
      );
    }
    return {
      mode: 'fresh',
      ephemeral: false,
      contextMode: 'full',
      sessionDir: null,
      keepSessionDir: false,
      sessionKey: nonCodexForcedIsolated ? null : explicitStartSessionKey,
      pendingThreadId: null,
      sessionResetReason: 'adapter_not_enabled',
      sessionMeta: null,
    };
  }

  // AGY 缺成员目录管理器不启用复用
  if (adapter === 'agy-acp' && !nonEmpty(input.worktreesDir)) {
    if (isSelfOnly) {
      failClosedSelfOnly('adapter_not_enabled', `成员 ${memberId} 缺少 AGY 持久会话目录配置，拒绝 self_only 冷启降级。`);
    }
    return {
      mode: 'fresh',
      ephemeral: false,
      contextMode: 'full',
      sessionDir: null,
      keepSessionDir: false,
      sessionKey: explicitStartSessionKey,
      pendingThreadId: null,
      sessionResetReason: 'adapter_not_enabled',
      sessionMeta: null,
    };
  }

  // 5. 同成员活跃或未释放 unknown 均报 BUSY
  const blockingPrior = persistentHistory.find(
    (r) => isActiveRunStatus(r.status) || (r.status === 'unknown' && r.releasedAt === null),
  );
  if (blockingPrior) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `成员 ${memberId} 仍有活跃或未释放的持久运行（${blockingPrior.runId}），禁止并发复用会话。`,
      {
        reason: 'session_busy',
        details: {
          reason: 'session_busy',
          memberId,
          conflictingRunIds: [blockingPrior.runId],
        },
      },
    );
  }

  const fingerprint =
    input.phase === 'launch' && nonEmpty(input.cwd)
      ? buildSessionFingerprint({
          adapter,
          model: input.model,
          thoughtLevel: input.thoughtLevel,
          mode: input.mode,
          access,
          cwd: input.cwd!,
        })
      : undefined;

  const agyTarget =
    adapter === 'agy-acp'
      ? computeAgyPersistentTarget({
          worktreesDir: input.worktreesDir,
          caseId: caseDetail.caseId,
          workerInstanceId,
          memberSlot,
        })
      : null;
  const agyDir = agyTarget?.sessionDir ?? null;
  const agyDefaultKey = agyTarget?.sessionKey ?? null;

  const prior = persistentHistory[persistentHistory.length - 1];
  const priorThreadCandidate = prior
    ? (nonEmpty(prior.binding['threadId']) ??
        nonEmpty(prior.binding['pendingThreadId']) ??
        nonEmpty(prior.input['threadId']))
    : null;
  const eligibleForInitialCaseThread =
    adapter === CODEX_ADAPTER_ID &&
    !prior &&
    !codexPolicy?.suppressCaseThread &&
    isMemberEligibleForCaseThread({ template, caseConfig, rosterMembers, memberId });

  const isIsolatedReviewSeed =
    turnSpec.sessionLifespan === 'isolated_seed' &&
    (stage === 'review' || stage === 'consult');

  const makeColdStart = (resetReason?: string): SessionReusePlan => {
    // self_only 同席增量复核严禁静默冷启冒充增量复核！
    if (isSelfOnly) {
      failClosedSelfOnly(
        resetReason ?? 'seed_missing',
        `成员 ${memberId} 的 self_only 原隔离持久盲审 seed 会话链已断（${resetReason ?? 'seed_missing'}），严禁冷启降级。`,
      );
    }
    // 冷启严禁回退过期 config.threadId，且遇阻断/失败/重置严禁沿用已失效的同线程绕过连续性核验；
    // 仅首轮合资格成员允许继承 caseThreadId，或后继显式指定不同于 prior 的新 threadId（explicit_thread_override）
    let targetTid: string | undefined;
    if (adapter === CODEX_ADAPTER_ID && !isIsolatedReviewSeed) {
      if (!prior) {
        targetTid =
          explicitRunThread ??
          (!codexPolicy?.suppressRunThread ? (memberConfigThread ?? undefined) : undefined) ??
          (eligibleForInitialCaseThread ? (caseThreadId ?? undefined) : undefined);
      } else if (explicitRunThread && explicitRunThread !== priorThreadCandidate) {
        targetTid = explicitRunThread;
      }
    }
    const codexKey = targetTid ? `${CODEX_THREAD_KEY_PREFIX}${targetTid}` : null;
    const sessionKey = isIsolatedReviewSeed
      ? adapter === 'agy-acp'
        ? agyDefaultKey
        : null
      : adapter === 'agy-acp'
        ? (explicitStartSessionKey ?? agyDefaultKey)
        : (explicitStartSessionKey ?? codexKey);

    const sessionMeta: Record<string, unknown> = {
      sessionMode: 'persistent',
      ...(isIsolatedReviewSeed ? { isolatedBlindSeed: true } : {}),
      ...(resetReason ? { sessionResetReason: resetReason } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
    return {
      mode: 'seed',
      ephemeral: false,
      contextMode: 'full',
      ...(targetTid ? { threadId: targetTid } : {}),
      sessionDir: agyDir,
      keepSessionDir: adapter === 'agy-acp',
      ...(adapter === 'agy-acp' && !workerInstanceId ? { memberSlot } : {}),
      sessionKey,
      pendingThreadId: targetTid ?? null,
      ...(resetReason ? { sessionResetReason: resetReason } : {}),
      sessionMeta,
      ...(fingerprint ? { fingerprint } : {}),
    };
  };

  // 6. 阶段资格检查（消费单源 CompiledTurnSpec.allowSessionResume：implement 与正常 salon_blind 首轮仅允许 seed）
  if (!turnSpec.allowSessionResume) {
    return makeColdStart('stage_requires_fresh_seed');
  }

  // 7. 仅考察最新一条持久 Run（绝不越过已释放 unknown 或失败轮复用更早成功轮）
  if (!prior) {
    return makeColdStart();
  }

  if ((prior.status === 'blocked' || prior.status === 'failed') && prior.reason === 'resume_failed') {
    return makeColdStart('prior_resume_failed');
  }
  if (prior.status !== 'completed') {
    return makeColdStart(`prior_${prior.status}`);
  }
  if (prior.releasedAt === null) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `成员 ${memberId} 最新持久运行 ${prior.runId} 尚未释放。`,
      { reason: 'session_busy', details: { conflictingRunIds: [prior.runId] } },
    );
  }

  // 盲写/盲审锚点须有对应 gather 广播且原始 seedRunId 确在广播选中集合内（连续 self_only 回溯至原始 seed 核验）
  const unlockPosts =
    prior.caseId === caseDetail.caseId
      ? caseDetail.posts
      : (store.queryCaseDetailAllPosts(prior.caseId, { viewer: 'internal_gather' })?.posts ?? []);
  const unlockCheck = checkSalonBlindRunUnlock(
    prior,
    unlockPosts,
    prior.caseId === caseDetail.caseId ? input.publishingSolicitPostId : undefined,
    prior.caseId === caseDetail.caseId ? input.publishingSelectedRunIds : undefined,
    historyScope,
    memberRuns,
    runId,
  );
  if (!unlockCheck.unlocked) {
    return makeColdStart(unlockCheck.reason ?? 'prior_blind_unpublished');
  }
  const keepIsolatedBlindMarker =
    isSelfOnly || prior.binding['isolatedBlindSeed'] === true;

  const checkPriorLaunchOrReserveDrift = (): 'observed_policy_drift' | 'fingerprint_changed' | null => {
    if (input.phase === 'launch' && fingerprint) {
      const priorFp = extractPriorRunFingerprint(prior, caseDetail);
      if (!priorFp || !fingerprintsEqual(fingerprint, priorFp)) {
        return 'fingerprint_changed';
      }
      return checkPriorObservedPolicyDrift({
        prior,
        adapter,
        access,
        requestedModel: fingerprint.model,
        effectiveMode: fingerprint.mode,
      });
    }
    if (input.phase === 'reserve') {
      return checkPriorObservedPolicyDrift({
        prior,
        adapter,
        access,
        requestedModel: input.model,
        effectiveMode: input.mode,
      });
    }
    return null;
  };

  if (adapter === CODEX_ADAPTER_ID) {
    const priorThreadId = nonEmpty(prior.binding['threadId']);
    if (!priorThreadId) return makeColdStart('prior_missing_thread_id');

    const priorTurnId = nonEmpty(prior.binding['turnId']) ?? nonEmpty(prior.turnId);
    if (!priorTurnId) return makeColdStart('prior_missing_turn_id');

    if (explicitRunThread && explicitRunThread !== priorThreadId) {
      return makeColdStart('explicit_thread_override');
    }

    const codexDrift = checkPriorLaunchOrReserveDrift();
    if (codexDrift) return makeColdStart(codexDrift);

    const derivedKey = `${CODEX_THREAD_KEY_PREFIX}${priorThreadId}`;
    const sessionKey = explicitStartSessionKey ?? derivedKey;
    const isReserve = input.phase === 'reserve';
    const refreshBlindTitle =
      !isReserve && prior.binding['threadTitleKind'] === 'blind_placeholder';

    return {
      mode: 'resume',
      ephemeral: false,
      contextMode: isReserve ? 'full' : 'delta',
      ...(isReserve ? {} : { resumedFromRunId: prior.runId }),
      ...(refreshBlindTitle ? { refreshBlindTitle: true } : {}),
      threadId: priorThreadId,
      expectedLastTurnId: priorTurnId,
      sessionDir: null,
      keepSessionDir: false,
      sessionKey,
      pendingThreadId: priorThreadId,
      sessionMeta: isReserve
        ? {
            sessionMode: 'persistent',
            pendingThreadId: priorThreadId,
            ...(keepIsolatedBlindMarker ? { isolatedBlindSeed: true } : {}),
          }
        : {
            sessionMode: 'persistent',
            resumedFromRunId: prior.runId,
            ...(keepIsolatedBlindMarker ? { isolatedBlindSeed: true } : {}),
            ...(fingerprint ? { fingerprint } : {}),
          },
      ...(fingerprint ? { fingerprint } : {}),
    };
  }

  // AGY 续聊：校验 acpSessionId 与预期持久目录存在性（目录缺失严禁静默重建）
  const priorSessionId =
    nonEmpty(prior.binding['acpSessionId']) ?? nonEmpty(prior.binding['sessionId']);
  if (!priorSessionId) return makeColdStart('prior_missing_session_id');

  const priorDir = nonEmpty(prior.binding['geminiDir']);
  if (agyDir && priorDir && foldPathKey(priorDir) !== foldPathKey(agyDir)) {
    return makeColdStart('session_dir_mismatch');
  }
  if (input.phase === 'launch' && agyDir && !fs.existsSync(agyDir)) {
    return makeColdStart('session_dir_missing');
  }

  const agyDrift = checkPriorLaunchOrReserveDrift();
  if (agyDrift) return makeColdStart(agyDrift);

  const isReserve = input.phase === 'reserve';
  return {
    mode: 'resume',
    ephemeral: false,
    contextMode: isReserve ? 'full' : 'delta',
    ...(isReserve ? {} : { resumedFromRunId: prior.runId }),
    resumeSessionId: priorSessionId,
    sessionDir: agyDir,
    keepSessionDir: true,
    ...(!workerInstanceId ? { memberSlot } : {}),
    sessionKey: explicitStartSessionKey ?? agyDefaultKey,
    pendingThreadId: null,
    sessionMeta: isReserve
      ? {
          sessionMode: 'persistent',
          ...(keepIsolatedBlindMarker ? { isolatedBlindSeed: true } : {}),
        }
      : {
          sessionMode: 'persistent',
          resumedFromRunId: prior.runId,
          ...(keepIsolatedBlindMarker ? { isolatedBlindSeed: true } : {}),
          ...(fingerprint ? { fingerprint } : {}),
        },
    ...(fingerprint ? { fingerprint } : {}),
  };
}

/**
 * 沿同成员/同 Worker 的 binding.resumedFromRunId 回溯连续会话链（断链即止，绝不跨重置）：
 * - 支持跨房追溯（按 workerInstanceId 核验归属），按 detail.caseId === currentCaseId 划分当前房专属已读集与简报交付状态；
 * - V6 房间按 rosterRevision 核验 deliveredPeerGuide，调席递增 rosterRevision 后自动失效重投最新白名单。
 */
export function collectResumeDeltaChain(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly memberId: string;
  readonly resumedFromRunId: string;
  readonly allReplies: readonly PostView[];
  readonly caseDetail?: CaseDetailView | null;
  readonly workerInstanceId?: string | null;
  readonly currentRosterRevision?: number;
}): ResumeDeltaChain {
  return collectWorkerAwareDeltaChain(params);
}

export function normalizeExplicitOrThreadKey(rawKey: string | null | undefined): string | null {
  return normalizeSessionResourceKey(rawKey);
}
