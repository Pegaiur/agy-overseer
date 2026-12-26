// packages/sidecar/src/session-reuse.ts — 共享会话归属规划器（6 字段指纹、Codex/AGY 续聊、资源键与跨轮 delta 连续链收集）

import fs from 'node:fs';
import {
  CODEX_ADAPTER_ID, ContractError, ERROR_CODES, isActiveRunStatus, isEphemeralRun,
  resolveCodexEphemeralPolicy, type CaseTemplate, type CompiledCasePlan, type ProtocolTurnContext, type RunAccess,
} from '@ovsr/protocol';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import { computePersistentGeminiDir, computePersistentSessionKey } from '@ovsr/drivers';
import {
  CODEX_THREAD_KEY_PREFIX, normalizeSessionResourceKey,
  type CaseDetailView, type PostView, type RunDetailView, type StoreHandle,
} from '@ovsr/store';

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
  readonly deliveredSourceKeys: ReadonlySet<string>;
  readonly previouslyDeliveredEntryPaths?: readonly string[];
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

function extractPriorRunFingerprint(
  prior: RunDetailView,
  caseDetail: CaseDetailView,
): SessionFingerprint | null {
  const rawFp = prior.binding['fingerprint'];
  if (rawFp && typeof rawFp === 'object' && !Array.isArray(rawFp)) {
    const fp = rawFp as Record<string, unknown>;
    if (
      typeof fp['adapter'] === 'string' &&
      typeof fp['cwdFolded'] === 'string' &&
      fp['cwdFolded'].length > 0 &&
      (fp['access'] === 'read' || fp['access'] === 'write')
    ) {
      return {
        adapter: fp['adapter'],
        model: nonEmpty(fp['model']),
        thoughtLevel: nonEmpty(fp['thoughtLevel']),
        mode: nonEmpty(fp['mode']) ?? 'auto',
        access: fp['access'],
        cwdFolded: fp['cwdFolded'],
      };
    }
  }

  const reqObj =
    prior.binding['requested'] && typeof prior.binding['requested'] === 'object'
      ? (prior.binding['requested'] as Record<string, unknown>)
      : {};
  const model =
    nonEmpty(prior.execution['model']) ??
    nonEmpty(reqObj['model']) ??
    nonEmpty(prior.input['model']);
  const thoughtLevel =
    nonEmpty(prior.execution['thoughtLevel']) ??
    nonEmpty(reqObj['effort']) ??
    nonEmpty(prior.input['thoughtLevel']);
  const mode =
    nonEmpty(prior.execution['mode']) ??
    nonEmpty(prior.input['mode']) ??
    'auto';

  const wsLc = prior.workspace?.lifecycle ?? {};
  const priorCwd =
    nonEmpty(prior.input['cwd']) ??
    (prior.workspace?.kind === 'worktree' ? nonEmpty(wsLc['worktreeCwd']) : null) ??
    nonEmpty(caseDetail.config['caseCwd']) ??
    nonEmpty(prior.workspace?.checkoutRoot) ??
    nonEmpty(caseDetail.projectRoot);
  if (!priorCwd) return null;

  return {
    adapter: prior.adapter,
    model,
    thoughtLevel,
    mode,
    access: prior.access,
    cwdFolded: foldPathKey(realpathSafe(priorCwd)),
  };
}

function resolveNormalizedStageAndVia(params: {
  readonly runInput: Readonly<Record<string, unknown>>;
  readonly triggerPost?: PostView;
  readonly template: CaseTemplate;
  readonly purpose: string;
}): { readonly stage: string; readonly via: string | null } {
  const tc =
    params.runInput['turnContext'] && typeof params.runInput['turnContext'] === 'object'
      ? (params.runInput['turnContext'] as Record<string, unknown>)
      : undefined;
  const triggerTc =
    params.triggerPost?.payload['turnContext'] &&
    typeof params.triggerPost.payload['turnContext'] === 'object'
      ? (params.triggerPost.payload['turnContext'] as Record<string, unknown>)
      : undefined;

  const phase = nonEmpty(params.runInput['phase']) ?? nonEmpty(params.triggerPost?.payload['phase']);
  let stage =
    nonEmpty(tc?.['stage']) ??
    nonEmpty(triggerTc?.['stage']) ??
    nonEmpty(params.triggerPost?.payload['stage']) ??
    phase ??
    (params.template === 'consult'
      ? 'consult'
      : params.template === 'review_loop'
        ? params.purpose === 'review'
          ? 'review'
          : params.purpose === 'rework'
            ? 'rework'
            : 'implement'
        : params.template === 'salon'
          ? 'salon_turn'
          : 'single');

  // 已公开 phase:'salon_turn' 纠正残留 stage:'salon_blind'
  if (phase === 'salon_turn' && stage === 'salon_blind') {
    stage = 'salon_turn';
  }

  const via =
    nonEmpty(tc?.['via']) ??
    nonEmpty(triggerTc?.['via']) ??
    nonEmpty(params.runInput['via']) ??
    nonEmpty(params.triggerPost?.payload['via']);

  return { stage, via };
}

function isRunExcludedFromPersistentHistory(
  run: RunDetailView,
  currentRunId: string,
): boolean {
  if (run.runId === currentRunId) return true;
  if (run.input['inlinePeerAsk'] === true) return true;
  const tc = run.input['turnContext'] as Record<string, unknown> | undefined;
  if (tc?.['via'] === 'ask_reply' || tc?.['stage'] === 'ask_reply') return true;
  if (isEphemeralRun({ input: run.input, binding: run.binding })) return true;
  return false;
}

function isSalonBlindRunUnlocked(
  prior: RunDetailView,
  posts: readonly PostView[],
  publishingSolicitPostId?: number,
): boolean {
  const tc = prior.input['turnContext'] as Record<string, unknown> | undefined;
  const priorStage = nonEmpty(tc?.['stage']);
  if (priorStage !== 'salon_blind') return true;
  if (prior.triggerPostId === null) return false;
  if (publishingSolicitPostId !== undefined && prior.triggerPostId === publishingSolicitPostId) {
    return true;
  }
  return posts.some(
    (p) =>
      p.kind === 'gather' &&
      p.refPostId === prior.triggerPostId &&
      p.payload['kind'] !== 'ask_gather',
  );
}

function isMemberEligibleForCaseThread(params: {
  readonly template: CaseTemplate;
  readonly caseConfig: Readonly<Record<string, unknown>>;
  readonly rosterMembers: readonly Readonly<Record<string, unknown>>[];
  readonly memberId: string;
}): boolean {
  const { template, caseConfig, rosterMembers, memberId } = params;
  if (template === 'single') return true;
  if (template === 'consult') return caseConfig['independentReview'] !== true;
  if (template === 'review_loop') {
    const lead =
      rosterMembers.find((m) => m['role'] === 'author' && m['access'] === 'write') ??
      rosterMembers.find((m) => m['access'] === 'write') ??
      rosterMembers[0];
    return lead?.['id'] === memberId;
  }
  if (template === 'salon') {
    if (caseConfig['startMode'] !== 'sequential') return false;
    const firstParticipant = rosterMembers.find((m) => m['role'] !== 'advisor');
    return firstParticipant?.['id'] === memberId;
  }
  return false;
}

function isStageEligibleForResume(stage: string, via: string | null): boolean {
  if (stage === 'salon_blind' || stage === 'review') return false;
  if (via === 'ask_return' || via === 'handover') return true;
  if (stage === 'implement') return false;
  return stage === 'rework' || stage === 'salon_turn' || stage === 'consult';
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
  readonly model?: string | null;
  readonly thoughtLevel?: string | null;
  readonly mode?: string | null;
  readonly cwd?: string;
  readonly worktreesDir?: string;
  readonly runInput: Readonly<Record<string, unknown>>;
  readonly triggerPost?: PostView;
  readonly explicitThreadId?: string | null;
  readonly currentTurnContext?: ProtocolTurnContext;
  /** 同事务正在齐卷发布的盲审 solicitPostId，仅解锁精确匹配该 triggerPostId 的盲写锚点。 */
  readonly publishingSolicitPostId?: number;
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
  const memberSlot = memberIndex >= 0 ? memberIndex + 1 : 1;
  const explicitStartSessionKey = store.extractExplicitMemberSessionKey(
    caseDetail.caseId,
    memberId,
    memberIndex,
    rosterMembers.length,
    adapter,
  );

  // 加载同成员所有 Run 明细并按 (createdAt ASC, id ASC) 排序
  const memberRuns: RunDetailView[] = caseDetail.runs
    .filter((r) => r.memberId === memberId)
    .map((r) => store.queryRunDetail(r.runId, 'internal_gather'))
    .filter((r): r is RunDetailView => r !== null)
    .sort((a, b) =>
      a.createdAt !== b.createdAt
        ? a.createdAt.localeCompare(b.createdAt)
        : a.runId.localeCompare(b.runId),
    );

  const persistentHistory = memberRuns.filter(
    (r) => !isRunExcludedFromPersistentHistory(r, runId),
  );

  const caseConfig = caseDetail.config;
  const explicitRunThread =
    nonEmpty(input.explicitThreadId) ?? nonEmpty(input.runInput['threadId']);
  const memberConfigThread = nonEmpty(
    rosterMembers.find((m) => m['id'] === memberId)?.['threadId'],
  );
  const caseThreadId = nonEmpty(caseConfig['threadId']);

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
  const codexPolicy = resolveCodexEphemeralPolicy({
    adapter,
    template,
    stage,
    via,
    independentReview: triggerIndependentReview,
    explicitReviewRetry: input.runInput['explicitReviewRetry'] === true,
    triggerPost: input.triggerPost
      ? {
          kind: input.triggerPost.kind,
          payload: input.triggerPost.payload,
        }
      : null,
    runInput: {
      ephemeral:
        typeof input.runInput['ephemeral'] === 'boolean'
          ? (input.runInput['ephemeral'] as boolean)
          : undefined,
      threadId: explicitRunThread ?? (persistentHistory.length === 0 ? memberConfigThread : null),
      explicitReviewRetry: input.runInput['explicitReviewRetry'] === true,
    },
    caseConfig: {
      ephemeral:
        typeof caseConfig['ephemeral'] === 'boolean'
          ? (caseConfig['ephemeral'] as boolean)
          : undefined,
      threadId: caseThreadId,
      codexDefaultEphemeral:
        typeof caseConfig['codexDefaultEphemeral'] === 'boolean'
          ? (caseConfig['codexDefaultEphemeral'] as boolean)
          : undefined,
      independentReview:
        typeof caseConfig['independentReview'] === 'boolean'
          ? (caseConfig['independentReview'] as boolean)
          : undefined,
    },
    hasPriorPersistentHistory: persistentHistory.length > 0,
  });

  // 2. 临时轮（含强制隔离盲审 / ask_reply / ephemeral 策略命中）：不继承主线程或主会话目录锁
  if (codexPolicy.isCodex && codexPolicy.ephemeral) {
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
    (via === 'ask_reply' ||
      stage === 'ask_reply' ||
      stage === 'review' ||
      input.runInput['inlinePeerAsk'] === true ||
      (stage === 'consult' &&
        input.runInput['resumeKind'] !== 'continue' &&
        input.runInput['resumeKind'] !== 'answer_human' &&
        (typeof triggerIndependentReview === 'boolean'
          ? triggerIndependentReview
          : caseConfig['independentReview'] === true)) ||
      (stage === 'salon_blind' &&
        (input.runInput['explicitReviewRetry'] === true ||
          input.triggerPost?.payload['explicitReviewRetry'] === true)));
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

  // 3. single 模板永不自动复用；持久 Codex 单发为 persistent_manual
  if (template === 'single') {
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
    return {
      mode: 'fresh',
      ephemeral: false,
      contextMode: 'full',
      sessionDir: null,
      keepSessionDir: false,
      memberSlot,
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

  const agyDir =
    adapter === 'agy-acp' && input.worktreesDir
      ? computePersistentGeminiDir(input.worktreesDir, caseDetail.caseId, memberSlot)
      : null;
  const agyDefaultKey =
    adapter === 'agy-acp'
      ? computePersistentSessionKey(caseDetail.caseId, memberSlot)
      : null;

  const prior = persistentHistory[persistentHistory.length - 1];
  const priorThreadCandidate = prior
    ? (nonEmpty(prior.binding['threadId']) ??
        nonEmpty(prior.binding['pendingThreadId']) ??
        nonEmpty(prior.input['threadId']))
    : null;
  const eligibleForInitialCaseThread =
    adapter === CODEX_ADAPTER_ID &&
    !prior &&
    !codexPolicy.suppressCaseThread &&
    isMemberEligibleForCaseThread({ template, caseConfig, rosterMembers, memberId });

  const makeColdStart = (resetReason?: string): SessionReusePlan => {
    // 冷启严禁回退过期 config.threadId，且遇阻断/失败/重置严禁沿用已失效的同线程绕过连续性核验；
    // 仅首轮合资格成员允许继承 caseThreadId，或后继显式指定不同于 prior 的新 threadId（explicit_thread_override）
    let targetTid: string | undefined;
    if (adapter === CODEX_ADAPTER_ID) {
      if (!prior) {
        targetTid =
          explicitRunThread ??
          (!codexPolicy.suppressRunThread ? (memberConfigThread ?? undefined) : undefined) ??
          (eligibleForInitialCaseThread ? (caseThreadId ?? undefined) : undefined);
      } else if (explicitRunThread && explicitRunThread !== priorThreadCandidate) {
        targetTid = explicitRunThread;
      }
    }
    const codexKey = targetTid ? `${CODEX_THREAD_KEY_PREFIX}${targetTid}` : null;
    const sessionKey =
      adapter === 'agy-acp'
        ? (explicitStartSessionKey ?? agyDefaultKey)
        : (explicitStartSessionKey ?? codexKey);

    const sessionMeta: Record<string, unknown> = {
      sessionMode: 'persistent',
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
      ...(adapter === 'agy-acp' ? { memberSlot } : {}),
      sessionKey,
      pendingThreadId: targetTid ?? null,
      ...(resetReason ? { sessionResetReason: resetReason } : {}),
      sessionMeta,
      ...(fingerprint ? { fingerprint } : {}),
    };
  };

  // 6. 阶段资格检查（implement 与正常 salon_blind 首轮仅允许 seed）
  if (!isStageEligibleForResume(stage, via)) {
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

  // 盲写锚点须有精确引用其 triggerPostId 的齐卷 broadcast 解锁（允许同事务正发布的同一 solicit）
  if (!isSalonBlindRunUnlocked(prior, caseDetail.posts, input.publishingSolicitPostId)) {
    return makeColdStart('prior_blind_unpublished');
  }

  if (adapter === CODEX_ADAPTER_ID) {
    const priorThreadId = nonEmpty(prior.binding['threadId']);
    if (!priorThreadId) return makeColdStart('prior_missing_thread_id');

    const priorTurnId = nonEmpty(prior.binding['turnId']) ?? nonEmpty(prior.turnId);
    if (!priorTurnId) return makeColdStart('prior_missing_turn_id');

    if (explicitRunThread && explicitRunThread !== priorThreadId) {
      return makeColdStart('explicit_thread_override');
    }

    if (input.phase === 'launch' && fingerprint) {
      const priorFp = extractPriorRunFingerprint(prior, caseDetail);
      if (!priorFp || !fingerprintsEqual(fingerprint, priorFp)) {
        return makeColdStart('fingerprint_changed');
      }
    }

    const derivedKey = `${CODEX_THREAD_KEY_PREFIX}${priorThreadId}`;
    const sessionKey = explicitStartSessionKey ?? derivedKey;
    const isReserve = input.phase === 'reserve';

    return {
      mode: 'resume',
      ephemeral: false,
      contextMode: isReserve ? 'full' : 'delta',
      ...(isReserve ? {} : { resumedFromRunId: prior.runId }),
      threadId: priorThreadId,
      expectedLastTurnId: priorTurnId,
      sessionDir: null,
      keepSessionDir: false,
      sessionKey,
      pendingThreadId: priorThreadId,
      sessionMeta: isReserve
        ? { sessionMode: 'persistent', pendingThreadId: priorThreadId }
        : {
            sessionMode: 'persistent',
            resumedFromRunId: prior.runId,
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

  if (input.phase === 'launch' && fingerprint) {
    const priorFp = extractPriorRunFingerprint(prior, caseDetail);
    if (!priorFp || !fingerprintsEqual(fingerprint, priorFp)) {
      return makeColdStart('fingerprint_changed');
    }
  }

  const isReserve = input.phase === 'reserve';
  return {
    mode: 'resume',
    ephemeral: false,
    contextMode: isReserve ? 'full' : 'delta',
    ...(isReserve ? {} : { resumedFromRunId: prior.runId }),
    resumeSessionId: priorSessionId,
    sessionDir: agyDir,
    keepSessionDir: true,
    memberSlot,
    sessionKey: explicitStartSessionKey ?? agyDefaultKey,
    pendingThreadId: null,
    sessionMeta: isReserve
      ? { sessionMode: 'persistent' }
      : {
          sessionMode: 'persistent',
          resumedFromRunId: prior.runId,
          ...(fingerprint ? { fingerprint } : {}),
        },
    ...(fingerprint ? { fingerprint } : {}),
  };
}

/**
 * 沿同成员 binding.resumedFromRunId 回溯连续会话链（断链即止，绝不跨重置）：
 * - chainRunIds：本连续链全部历史 Run ID；
 * - seenReplyPostIds：链内各轮 deliveredReplyPostIds 并集 + 同成员在链内自产 reply 帖 ID；
 * - deliveredSourceKeys：链内完整交付过的 "<sourceRunId>:<default|changes>" 键集合；
 * - previouslyDeliveredEntryPaths：链内最近一次实际投递的 entryPaths。
 */
export function collectResumeDeltaChain(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly memberId: string;
  readonly resumedFromRunId: string;
  readonly allReplies: readonly PostView[];
}): ResumeDeltaChain {
  const { store, memberId, resumedFromRunId, allReplies } = params;
  const chainRunIds = new Set<string>();
  const seenReplyPostIds = new Set<number>();
  const deliveredSourceKeys = new Set<string>();
  let previouslyDeliveredEntryPaths: readonly string[] | undefined;

  let cursor: string | null = resumedFromRunId;
  while (cursor && !chainRunIds.has(cursor)) {
    const detail = store.queryRunDetail(cursor, 'internal_gather');
    if (!detail || detail.memberId !== memberId) break;
    chainRunIds.add(detail.runId);

    const b = detail.binding;
    if (Array.isArray(b['deliveredReplyPostIds'])) {
      for (const id of b['deliveredReplyPostIds']) {
        if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
          seenReplyPostIds.add(id);
        }
      }
    }
    const srcId = nonEmpty(b['deliveredSourceRunId']);
    if (srcId) {
      const srcMode = b['deliveredSourceMode'] === 'changes' ? 'changes' : 'default';
      deliveredSourceKeys.add(`${srcId}:${srcMode}`);
    }
    if (!previouslyDeliveredEntryPaths && Array.isArray(b['deliveredEntryPaths'])) {
      const entries = (b['deliveredEntryPaths'] as unknown[]).filter(
        (x): x is string => typeof x === 'string' && x.trim().length > 0,
      );
      if (entries.length > 0) {
        previouslyDeliveredEntryPaths = entries;
      }
    }

    cursor = nonEmpty(b['resumedFromRunId']);
  }

  // 同成员且 sourceRunId 属本连续链的自产 reply 纳入已读集合
  for (const post of allReplies) {
    if (
      post.kind === 'reply' &&
      post.fromMember === memberId &&
      post.sourceRunId !== null &&
      chainRunIds.has(post.sourceRunId)
    ) {
      seenReplyPostIds.add(post.id);
    }
  }

  return {
    chainRunIds,
    seenReplyPostIds,
    deliveredSourceKeys,
    ...(previouslyDeliveredEntryPaths ? { previouslyDeliveredEntryPaths } : {}),
  };
}

export function normalizeExplicitOrThreadKey(rawKey: string | null | undefined): string | null {
  return normalizeSessionResourceKey(rawKey);
}
