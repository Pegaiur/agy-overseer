// v4 跨轮次 ACP 会话复用、兼容指纹、稳定名册槽位与安全目录清理门禁（Sidecar 层纯模块）：
// 仅依赖 shared/* 与 platform/fs-security.mjs，零 adapters/store/mcp/ui 导入，零磁盘写副作用。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { isActiveRunStatus, isPlainObject, normalizeCodexThreadKey, pickNonEmptyString } from '../shared/primitives.mjs';
import { normalizeLocalWinPathLexical, realpathSafe } from '../platform/fs-security.mjs';

export const AGY_DIR_LOCK_PREFIX = 'agy-dir:';

/**
 * 归一化本地目录用于跨轮路径一致性比较（经 fs-security.realpathSafe 展开 8.3/Junction，Windows 大小写折叠）。
 */
export function foldLocalDirForCompare(dirPath) {
  const raw = pickNonEmptyString(dirPath);
  if (!raw) return null;
  let resolved = raw;
  try {
    resolved = realpathSafe(raw) || raw;
  } catch {
    resolved = raw;
  }
  const lex = normalizeLocalWinPathLexical(resolved);
  const normalized = lex?.ok && typeof lex.normalized === 'string' ? lex.normalized : resolved;
  const trimmed = normalized.replace(/[\\/]+$/, '') || normalized;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * 按 Case 冻结名册的稳定序号推导纯 ASCII 目录槽位（m1..m8），彻底杜绝非 ASCII/特殊字符与命名空间碰撞。
 */
export function resolveMemberSlot(caseRecord, memberId) {
  if (!memberId || typeof memberId !== 'string') return null;
  const members = Array.isArray(caseRecord?.members) ? caseRecord.members : [];
  const idx = members.findIndex((m) => m && m.id === memberId);
  if (idx < 0) return null;
  return `m${idx + 1}`;
}

/**
 * 归一化 codex-gpt 成员会话键：裸线程 ID 统一补齐 codex-thread: 前缀，带前缀显式键保持原样。
 */
export function normalizeCodexMemberSessionKey(rawKey) {
  const trimmed = pickNonEmptyString(rawKey);
  if (!trimmed) return null;
  return !trimmed.includes(':') ? normalizeCodexThreadKey(trimmed) : trimmed;
}

/**
 * 构造 agy-acp 成员持久目录的确定性排他锁键。
 */
export function buildAgyMemberSessionLockKey(caseId, memberSlot) {
  const cid = pickNonEmptyString(caseId);
  const slot = pickNonEmptyString(memberSlot);
  if (!cid || !slot) return null;
  return `${AGY_DIR_LOCK_PREFIX}${cid}:${slot}`;
}

/**
 * 构造最小必要的会话兼容指纹（严格区分请求配置与观察配置；不含易变 peerToken/runId/端口）。
 */
export function buildSessionFingerprint({ adapter, execution = null, access = null, workspaceDir = null } = {}) {
  return {
    adapter: pickNonEmptyString(adapter) ?? null,
    model: pickNonEmptyString(execution?.model) ?? null,
    thoughtLevel: pickNonEmptyString(execution?.thoughtLevel) ?? null,
    mode: pickNonEmptyString(execution?.mode) ?? 'auto',
    access: pickNonEmptyString(access) ?? null,
    cwdFolded: foldLocalDirForCompare(workspaceDir),
  };
}

/**
 * 比较两个会话兼容指纹是否完全相等。
 */
export function areSessionFingerprintsEqual(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  return (
    a.adapter === b.adapter &&
    a.model === b.model &&
    a.thoughtLevel === b.thoughtLevel &&
    a.mode === b.mode &&
    a.access === b.access &&
    a.cwdFolded === b.cwdFolded &&
    a.cwdFolded !== null
  );
}

/**
 * 从原始 start 控制帖提取用户显式传入的 member.sessionKey（绝不依赖运行期会被同步覆写的 member.sessionKey）。
 * 仅在建案事务落盘前（尚无 caseRecord.id 且无 start 帖）才读取草稿 member.sessionKey。
 */
export function resolveExplicitStartMemberSessionKey(caseRecord, memberId, { store = null, member = null } = {}) {
  if (!caseRecord || !memberId) return null;
  let startPost = null;
  if (Array.isArray(caseRecord.posts)) {
    startPost = caseRecord.posts.find((p) => p?.kind === 'control' && p?.payload?.action === 'start') ?? null;
  }
  if (!startPost && caseRecord.id && typeof store?.posts?.listPostsByCaseAndKind === 'function') {
    const controls = store.posts.listPostsByCaseAndKind(caseRecord.id, 'control', { viewer: 'internal_gather' });
    startPost = controls.find((p) => p?.payload?.action === 'start') ?? null;
  }
  if (!startPost) {
    return !pickNonEmptyString(caseRecord.id) ? (pickNonEmptyString(member?.sessionKey) ?? null) : null;
  }
  const intentMembers = startPost?.payload?.intent?.members;
  if (!Array.isArray(intentMembers) || intentMembers.length === 0) return null;

  let matched = intentMembers.find((m) => m && m.id === memberId) ?? null;
  if (!matched && Array.isArray(caseRecord.members) && intentMembers.length === caseRecord.members.length) {
    const idx = caseRecord.members.findIndex((m) => m && m.id === memberId);
    if (idx >= 0) matched = intentMembers[idx] ?? null;
  }
  return pickNonEmptyString(matched?.sessionKey) ?? null;
}

/**
 * 解析当前运行对应的协议 stage 与 via（优先读取 TurnContext，向后兼容旧 phase）。
 * 盲写齐卷后的公开定向续跑（phase='salon_turn' 且非独立盲写触发）统一归一化为 salon_turn，避免遗留 stage='salon_blind' 误判为盲写种子。
 */
export function resolveRunStageAndVia(caseRecord, run = null, triggerPost = null) {
  const tc = isPlainObject(run?.input?.turnContext)
    ? run.input.turnContext
    : (isPlainObject(triggerPost?.payload?.turnContext) ? triggerPost.payload.turnContext : null);
  const phase = pickNonEmptyString(run?.input?.phase, triggerPost?.payload?.phase) ?? null;
  const rawStage = pickNonEmptyString(tc?.stage, phase, caseRecord?.template) ?? null;
  const isPublicSalonTurn =
    caseRecord?.template === 'salon' &&
    phase === 'salon_turn' &&
    triggerPost?.payload?.independentReview !== true;
  const stage = isPublicSalonTurn && rawStage === 'salon_blind' ? 'salon_turn' : rawStage;
  const via =
    pickNonEmptyString(tc?.via) ??
    (phase === 'ask_reply' || phase === 'ask_return' || phase === 'handover' ? phase : null);
  return { stage, via, phase };
}

/**
 * 判断某次运行是否符合跨轮持久会话复用资格（严格执行盲审、ask_reply 与 single 隔离红线）。
 */
export function classifySessionEligibility({
  caseRecord,
  member = null,
  run = null,
  triggerPost = null,
  adapter = null,
  worktreeManager = null,
} = {}) {
  const effectiveAdapter = pickNonEmptyString(adapter, run?.adapter, member?.adapter);
  const isCodex = effectiveAdapter === 'codex-gpt';
  if (effectiveAdapter !== 'agy-acp' && !isCodex) {
    return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, reason: 'adapter_not_enabled' };
  }
  if (
    !isCodex &&
    (typeof worktreeManager?.ensureMemberSessionDir !== 'function' ||
      typeof worktreeManager?.getExpectedMemberSessionDir !== 'function')
  ) {
    return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, reason: 'no_session_dir_manager' };
  }

  const { stage, via, phase } = resolveRunStageAndVia(caseRecord, run, triggerPost);
  const template = caseRecord?.template ?? null;
  const isCodexEphemeral =
    isCodex && (caseRecord?.config?.ephemeral === true || run?.input?.ephemeral === true);

  // 1. 临时答疑轮（inline / end_turn）：绝不复用或污染被问者主会话
  if (via === 'ask_reply' || phase === 'ask_reply' || triggerPost?.kind === 'ask') {
    return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, isAskReply: true, stage, via, reason: 'ask_reply_isolated' };
  }

  // 2. 盲审与盲写隔离边界（优先于 ephemeral，保证 isBlindIsolated 不被掩盖）
  const isBlindTrigger = triggerPost?.kind === 'solicit' && triggerPost.payload?.independentReview === true;
  if (isBlindTrigger || stage === 'review' || stage === 'salon_blind') {
    if (
      template === 'salon' &&
      stage === 'salon_blind' &&
      triggerPost?.payload?.explicitReviewRetry !== true &&
      run?.input?.explicitReviewRetry !== true
    ) {
      if (isCodexEphemeral) {
        return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, stage, via, reason: 'ephemeral' };
      }
      // salon_blind 首轮独立 seed：严禁 resume，仅在成员无旧持久会话时建立种子
      return {
        eligible: true,
        allowResume: false,
        allowSeed: true,
        isBlindSeed: true,
        stage,
        via,
        reason: 'salon_blind_seed',
      };
    }
    return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, isBlindIsolated: true, stage, via, reason: 'blind_review_isolated' };
  }

  // 3. 独立盲咨（consult + independentReview=true）全程隔离
  if (template === 'consult' && caseRecord?.config?.independentReview === true) {
    return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, isBlindIsolated: true, stage, via, reason: 'blind_consult_isolated' };
  }

  // 4. codex-gpt 显式临时模式禁用跨轮复用
  if (isCodexEphemeral) {
    return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, stage, via, reason: 'ephemeral' };
  }

  // 5. single 模板默认 ephemeral（maxRuns=1 占比极高，免目录维护成本）
  if (template === 'single' || stage === 'single') {
    return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, stage, via, reason: 'single_ephemeral' };
  }

  // 6. 允许持久化的多轮主路径（review_loop 作者、公开 salon_turn、非盲 consult、ask_return、handover）
  if (via === 'ask_return' || via === 'handover') {
    return { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false, stage, via, reason: `${via}_eligible` };
  }
  if (template === 'review_loop' && stage === 'implement') {
    return { eligible: true, allowResume: false, allowSeed: true, isBlindSeed: false, stage, via, reason: 'implement_seed' };
  }
  if (template === 'review_loop' && stage === 'rework') {
    return { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false, stage, via, reason: 'rework_eligible' };
  }
  if (template === 'salon' && stage === 'salon_turn') {
    return { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false, stage, via, reason: 'salon_turn_eligible' };
  }
  if (template === 'consult' && stage === 'consult') {
    return { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false, stage, via, reason: 'consult_eligible' };
  }

  return { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false, stage, via, reason: 'stage_not_eligible' };
}

/**
 * 在预留或启动前计算 agy-acp 的排他锁键（遵循两段式预占：未获 caseId 时不合成 agy-dir: 锁键）。
 */
export function resolveAgyPersistentSessionKey({
  caseRecord,
  member,
  run = null,
  triggerPost = null,
  adapter = null,
  worktreeManager = null,
  store = null,
} = {}) {
  const effectiveAdapter = pickNonEmptyString(adapter, run?.adapter, member?.adapter);
  if (effectiveAdapter !== 'agy-acp') {
    return { handled: false, sessionKey: null };
  }
  const elig = classifySessionEligibility({ caseRecord, member, run, triggerPost, adapter: effectiveAdapter, worktreeManager });
  const explicitStartKey = resolveExplicitStartMemberSessionKey(caseRecord, member?.id, { store, member });

  if (elig.isAskReply) {
    // 临时答疑轮绝不继承 agy-dir: 锁键；仅当用户显式配置了跨案键时予以保留
    return { handled: true, sessionKey: explicitStartKey, isBlindSeed: false };
  }
  if (elig.isBlindIsolated) {
    return { handled: true, sessionKey: null, isBlindSeed: false };
  }
  if (!elig.eligible) {
    return { handled: false, sessionKey: null };
  }
  if (!pickNonEmptyString(caseRecord?.id)) {
    // 建案事务尚未分配 caseId：留待 launchOneRun 拿到真实 caseId 后在目录 I/O 前经 reserve_keys 原子锁键
    return { handled: true, sessionKey: explicitStartKey, isBlindSeed: elig.isBlindSeed };
  }
  const slot = resolveMemberSlot(caseRecord, member?.id);
  const dirLockKey = buildAgyMemberSessionLockKey(caseRecord.id, slot);
  return {
    handled: true,
    sessionKey: explicitStartKey || dirLockKey,
    isBlindSeed: elig.isBlindSeed,
  };
}

function isPersistentMemberRun(run, dirLockKey) {
  if (!run || typeof run !== 'object') return false;
  if (run.input?.phase === 'ask_reply' || run.input?.turnContext?.via === 'ask_reply') return false;
  if (run.binding?.sessionMode === 'ephemeral') return false;
  if (run.adapter === 'codex-gpt') {
    if (run.binding?.ephemeral === true || run.input?.ephemeral === true) return false;
    if (run.binding?.sessionMode === 'persistent') return true;
    if (pickNonEmptyString(run.binding?.threadId)) return true;
    if (pickNonEmptyString(run.binding?.pendingThreadId)) return true;
    return false;
  }
  if (run.binding?.sessionMode === 'persistent') return true;
  if (pickNonEmptyString(run.binding?.sessionDir)) return true;
  if (dirLockKey && run.sessionKey === dirLockKey) return true;
  return false;
}

function listMemberPersistentRuns(caseRecord, memberId, dirLockKey, { excludeRunId = null } = {}) {
  const runs = Array.isArray(caseRecord?.runs) ? caseRecord.runs : [];
  return runs
    .filter((r) => r && r.memberId === memberId && r.id !== excludeRunId && isPersistentMemberRun(r, dirLockKey))
    .sort((a, b) => {
      const ca = Number(a.createdAt || 0);
      const cb = Number(b.createdAt || 0);
      if (ca !== cb) return ca - cb;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
}

/**
 * 由 codex-gpt sessionPlan 构造启动前待持久化的绑定元数据（不含保留键 threadId/turnId/sessionKey）。
 */
export function buildCodexPendingBinding(sessionPlan) {
  if (!sessionPlan || (sessionPlan.mode !== 'seed' && sessionPlan.mode !== 'resume')) {
    return null;
  }
  return {
    sessionMode: 'persistent',
    ...(sessionPlan.mode === 'resume' && sessionPlan.resumeSessionId
      ? { pendingThreadId: sessionPlan.resumeSessionId }
      : {}),
    ...(sessionPlan.sessionMeta?.sessionResetReason
      ? { sessionResetReason: sessionPlan.sessionMeta.sessionResetReason }
      : {}),
    ...(sessionPlan.sessionMeta?.resumedFromRunId
      ? { resumedFromRunId: sessionPlan.sessionMeta.resumedFromRunId }
      : {}),
    ...(sessionPlan.sessionMeta?.sessionFingerprint
      ? { sessionFingerprint: sessionPlan.sessionMeta.sessionFingerprint }
      : {}),
  };
}

/**
 * 推导 codex-gpt 预留阶段的实际目标线程与初始绑定元数据（纯计算，不依赖广播已落账与最终 workspaceDir）。
 * - 无历史持久运行：handled=false，调用方沿用首次运行的 config.threadId 语义。
 * - 存在历史持久运行：严格以最新 lastRun 决定待续目标线程或冷启重置，绝不回退已被隔离/过期的 config.threadId。
 */
export function resolveCodexReserveTarget({
  caseRecord,
  member,
  run = null,
  triggerPost = null,
  adapter = null,
  excludeRunId = run?.id ?? null,
} = {}) {
  const effectiveAdapter = pickNonEmptyString(adapter, run?.adapter, member?.adapter);
  if (effectiveAdapter !== 'codex-gpt') {
    return { handled: false, pendingThreadId: null, sessionResetReason: null, binding: null };
  }
  const elig = classifySessionEligibility({
    caseRecord,
    member,
    run,
    triggerPost,
    adapter: effectiveAdapter,
  });
  if (!elig.eligible || elig.isBlindSeed) {
    return { handled: false, pendingThreadId: null, sessionResetReason: null, binding: null };
  }
  const priorRuns = listMemberPersistentRuns(caseRecord, member?.id, null, { excludeRunId });
  if (priorRuns.length === 0) {
    return { handled: false, pendingThreadId: null, sessionResetReason: null, binding: null };
  }
  const lastRun = priorRuns[priorRuns.length - 1];
  const requestedRunThreadId = pickNonEmptyString(run?.input?.threadId);
  const anchorThreadId = lastRun.adapter === 'codex-gpt' ? pickNonEmptyString(lastRun.binding?.threadId) : null;
  const anchorTurnId = lastRun.adapter === 'codex-gpt' ? pickNonEmptyString(lastRun.binding?.turnId, lastRun.turnId) : null;

  let resetReason = null;
  if (!elig.allowResume) {
    resetReason = 'stage_requires_fresh_seed';
  } else if (lastRun.status !== 'completed' || lastRun.releasedAt === null) {
    resetReason = lastRun.reason === 'resume_failed' ? 'prior_resume_failed' : `prior_${lastRun.status}`;
  } else if (!anchorThreadId) {
    resetReason = 'prior_missing_thread_id';
  } else if (!anchorTurnId) {
    resetReason = 'prior_missing_turn_id';
  } else if (requestedRunThreadId && requestedRunThreadId !== anchorThreadId) {
    resetReason = 'explicit_thread_override';
  }

  if (!resetReason) {
    return {
      handled: true,
      pendingThreadId: anchorThreadId,
      sessionResetReason: null,
      binding: {
        sessionMode: 'persistent',
        pendingThreadId: anchorThreadId,
      },
    };
  }
  return {
    handled: true,
    pendingThreadId: null,
    sessionResetReason: resetReason,
    binding: {
      sessionMode: 'persistent',
      sessionResetReason: resetReason,
    },
  };
}

/**
 * 在 launchOneRun（事务外、拿到最新 Case 与真实 workspaceDir 后）解析本次运行的会话复用计划（零磁盘写副作用）。
 */
export function resolveMemberSessionPlan({
  caseRecord,
  member,
  run,
  triggerPost = null,
  execution = null,
  workspaceDir = null,
  worktreeManager = null,
  store = null,
  excludeRunId = run?.id ?? null,
} = {}) {
  const effectiveAdapter = pickNonEmptyString(run?.adapter, member?.adapter);
  const elig = classifySessionEligibility({
    caseRecord,
    member,
    run,
    triggerPost,
    adapter: effectiveAdapter,
    worktreeManager,
  });
  const explicitStartKey = resolveExplicitStartMemberSessionKey(caseRecord, member?.id, { store, member });

  if (!elig.eligible) {
    const ephemeralSessionKey =
      effectiveAdapter === 'agy-acp' && !elig.isBlindIsolated
        ? explicitStartKey
        : effectiveAdapter === 'codex-gpt' && !elig.isBlindIsolated
          ? normalizeCodexMemberSessionKey(explicitStartKey)
          : null;
    return {
      mode: 'ephemeral',
      reason: elig.reason,
      slot: null,
      sessionDir: null,
      staleSessionDir: null,
      resumeSessionId: null,
      expectedLastTurnId: null,
      resumedFromRunId: null,
      keepSessionDir: false,
      requireExistingSessionDir: false,
      resetStaleDir: false,
      // 临时资格与显式锁键保护解耦：非盲 single / ask_reply 等仍须透传原始 start 显式 sessionKey 供跨案互斥
      sessionKey: ephemeralSessionKey,
      sessionMeta: effectiveAdapter === 'agy-acp' || effectiveAdapter === 'codex-gpt'
        ? { sessionMode: 'ephemeral' }
        : null,
    };
  }

  // codex-gpt 轻量跨轮 thread/resume 规划（无磁盘会话目录，不合成 agy-dir: 键）
  if (effectiveAdapter === 'codex-gpt') {
    const explicitCodexLockKey = normalizeCodexMemberSessionKey(explicitStartKey);
    if (!pickNonEmptyString(caseRecord?.id)) {
      return {
        mode: 'ephemeral',
        reason: 'case_id_missing',
        slot: null,
        sessionDir: null,
        staleSessionDir: null,
        resumeSessionId: null,
        expectedLastTurnId: null,
        resumedFromRunId: null,
        keepSessionDir: false,
        requireExistingSessionDir: false,
        resetStaleDir: false,
        sessionKey: explicitCodexLockKey,
        sessionMeta: { sessionMode: 'ephemeral' },
      };
    }

    const fingerprint = buildSessionFingerprint({
      adapter: effectiveAdapter,
      execution,
      access: run?.access ?? member?.access,
      workspaceDir,
    });
    const priorRuns = listMemberPersistentRuns(caseRecord, member.id, null, { excludeRunId });

    const blockingRuns = priorRuns.filter(
      (r) => isActiveRunStatus(r.status) || (r.status === 'unknown' && r.releasedAt === null),
    );
    if (blockingRuns.length > 0) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        `成员 ${member.id} 的持久会话仍被未停稳或未释放运行占用（${blockingRuns.map((r) => r.id).join(', ')}）。`,
        {
          reason: 'session_unreleased',
          conflictingRunIds: blockingRuns.map((r) => r.id),
        },
      );
    }

    if (elig.isBlindSeed && priorRuns.length > 0) {
      return {
        mode: 'ephemeral',
        reason: 'salon_blind_prior_exists',
        slot: null,
        sessionDir: null,
        staleSessionDir: null,
        resumeSessionId: null,
        expectedLastTurnId: null,
        resumedFromRunId: null,
        keepSessionDir: false,
        requireExistingSessionDir: false,
        resetStaleDir: false,
        sessionKey: null,
        sessionMeta: { sessionMode: 'ephemeral' },
      };
    }

    if (priorRuns.length === 0) {
      return {
        mode: 'seed',
        reason: elig.reason,
        slot: null,
        sessionDir: null,
        staleSessionDir: null,
        resumeSessionId: null,
        expectedLastTurnId: null,
        resumedFromRunId: null,
        keepSessionDir: false,
        requireExistingSessionDir: false,
        resetStaleDir: false,
        sessionKey: explicitCodexLockKey,
        sessionMeta: {
          sessionMode: 'persistent',
          sessionFingerprint: fingerprint,
          contextMode: 'full',
        },
      };
    }

    const lastRun = priorRuns[priorRuns.length - 1];
    const requestedRunThreadId = pickNonEmptyString(run?.input?.threadId);
    const anchorThreadId = lastRun.adapter === 'codex-gpt' ? pickNonEmptyString(lastRun.binding?.threadId) : null;
    const anchorTurnId = lastRun.adapter === 'codex-gpt' ? pickNonEmptyString(lastRun.binding?.turnId, lastRun.turnId) : null;
    let resetReason = null;

    if (!elig.allowResume) {
      resetReason = 'stage_requires_fresh_seed';
    } else if (lastRun.status !== 'completed' || lastRun.releasedAt === null) {
      resetReason = lastRun.reason === 'resume_failed' ? 'prior_resume_failed' : `prior_${lastRun.status}`;
    } else if (!anchorThreadId) {
      resetReason = 'prior_missing_thread_id';
    } else if (!anchorTurnId) {
      resetReason = 'prior_missing_turn_id';
    } else if (requestedRunThreadId && requestedRunThreadId !== anchorThreadId) {
      resetReason = 'explicit_thread_override';
    } else if (!areSessionFingerprintsEqual(lastRun.binding?.sessionFingerprint, fingerprint)) {
      resetReason = 'fingerprint_changed';
    } else {
      const lastStage = lastRun.input?.turnContext?.stage ?? lastRun.input?.phase ?? null;
      if (lastStage === 'salon_blind') {
        const gatherBc =
          lastRun.triggerPostId && typeof store?.posts?.getGatherBroadcastForSolicit === 'function'
            ? store.posts.getGatherBroadcastForSolicit(lastRun.triggerPostId)
            : null;
        if (!gatherBc) {
          resetReason = 'prior_blind_unpublished';
        }
      }
    }

    if (!resetReason) {
      return {
        mode: 'resume',
        reason: elig.reason,
        slot: null,
        sessionDir: null,
        staleSessionDir: null,
        resumeSessionId: anchorThreadId,
        expectedLastTurnId: anchorTurnId,
        resumedFromRunId: lastRun.id,
        keepSessionDir: false,
        requireExistingSessionDir: false,
        resetStaleDir: false,
        sessionKey: explicitCodexLockKey || normalizeCodexThreadKey(anchorThreadId),
        sessionMeta: {
          sessionMode: 'persistent',
          resumedFromRunId: lastRun.id,
          sessionFingerprint: fingerprint,
          contextMode: 'full',
        },
      };
    }

    return {
      mode: 'seed',
      reason: resetReason,
      slot: null,
      sessionDir: null,
      staleSessionDir: null,
      resumeSessionId: null,
      expectedLastTurnId: null,
      resumedFromRunId: null,
      keepSessionDir: false,
      requireExistingSessionDir: false,
      resetStaleDir: false,
      sessionResetReason: resetReason,
      sessionKey: explicitCodexLockKey,
      sessionMeta: {
        sessionMode: 'persistent',
        sessionFingerprint: fingerprint,
        contextMode: 'full',
        sessionResetReason: resetReason,
      },
    };
  }

  const slot = resolveMemberSlot(caseRecord, member?.id);
  if (!slot || !pickNonEmptyString(caseRecord?.id)) {
    return {
      mode: 'ephemeral',
      reason: 'member_slot_missing',
      slot: null,
      sessionDir: null,
      staleSessionDir: null,
      resumeSessionId: null,
      resumedFromRunId: null,
      keepSessionDir: false,
      requireExistingSessionDir: false,
      resetStaleDir: false,
      sessionKey: explicitStartKey,
      sessionMeta: { sessionMode: 'ephemeral' },
    };
  }

  const expectedDir = worktreeManager.getExpectedMemberSessionDir(caseRecord.id, slot);
  const dirLockKey = buildAgyMemberSessionLockKey(caseRecord.id, slot);
  const effectiveLockKey = explicitStartKey || dirLockKey;
  const fingerprint = buildSessionFingerprint({
    adapter: effectiveAdapter,
    execution,
    access: run?.access ?? member?.access,
    workspaceDir,
  });

  // P0-2：扫描其他持久运行（显式排除当前已预占的 excludeRunId）
  const priorRuns = listMemberPersistentRuns(caseRecord, member.id, dirLockKey, { excludeRunId });

  // 1. 安全阻断：任一其他持久运行仍在活跃态或处于未释放 unknown，一律 BUSY 拒派
  const blockingRuns = priorRuns.filter(
    (r) => isActiveRunStatus(r.status) || (r.status === 'unknown' && r.releasedAt === null),
  );
  if (blockingRuns.length > 0) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `成员 ${member.id} 的持久会话目录仍被未停稳或未释放运行占用（${blockingRuns.map((r) => r.id).join(', ')}）。`,
      {
        reason: 'session_dir_unreleased',
        conflictingRunIds: blockingRuns.map((r) => r.id),
      },
    );
  }

  // 2. salon_blind 首轮独立空目录 seed：仅当尚无任何持久运行，绝不触碰旧目录
  if (elig.isBlindSeed) {
    if (priorRuns.length > 0) {
      return {
        mode: 'ephemeral',
        reason: 'salon_blind_prior_exists',
        slot,
        sessionDir: null,
        staleSessionDir: null,
        resumeSessionId: null,
        resumedFromRunId: null,
        keepSessionDir: false,
        requireExistingSessionDir: false,
        resetStaleDir: false,
        sessionKey: null,
        sessionMeta: { sessionMode: 'ephemeral' },
      };
    }
    return {
      mode: 'seed',
      reason: elig.reason,
      slot,
      sessionDir: expectedDir,
      staleSessionDir: null,
      resumeSessionId: null,
      resumedFromRunId: null,
      keepSessionDir: true,
      requireExistingSessionDir: false,
      resetStaleDir: false,
      sessionKey: effectiveLockKey,
      sessionMeta: {
        sessionMode: 'persistent',
        sessionSlot: slot,
        sessionFingerprint: fingerprint,
        contextMode: 'full',
      },
    };
  }

  // 3. 首次建立持久会话
  if (priorRuns.length === 0) {
    return {
      mode: 'seed',
      reason: elig.reason,
      slot,
      sessionDir: expectedDir,
      staleSessionDir: null,
      resumeSessionId: null,
      resumedFromRunId: null,
      keepSessionDir: true,
      requireExistingSessionDir: false,
      resetStaleDir: false,
      sessionKey: effectiveLockKey,
      sessionMeta: {
        sessionMode: 'persistent',
        sessionSlot: slot,
        sessionFingerprint: fingerprint,
        contextMode: 'full',
      },
    };
  }

  // 4. 严格考察最新一条持久运行 lastRun（严禁跳过中间失败/取消/unknown 运行）
  const lastRun = priorRuns[priorRuns.length - 1];
  let resetReason = null;

  if (!elig.allowResume) {
    resetReason = 'stage_requires_fresh_seed';
  } else if (lastRun.status !== 'completed' || lastRun.releasedAt === null) {
    resetReason = lastRun.reason === 'resume_failed' ? 'prior_resume_failed' : `prior_${lastRun.status}`;
  } else {
    const anchorSessionId = pickNonEmptyString(lastRun.binding?.acpSessionId);
    const anchorDirFolded = foldLocalDirForCompare(lastRun.binding?.sessionDir);
    const expectedDirFolded = foldLocalDirForCompare(expectedDir);
    if (!anchorSessionId) {
      resetReason = 'prior_missing_session_id';
    } else if (!anchorDirFolded || !expectedDirFolded || anchorDirFolded !== expectedDirFolded) {
      resetReason = 'session_dir_mismatch';
    } else if (!areSessionFingerprintsEqual(lastRun.binding?.sessionFingerprint, fingerprint)) {
      resetReason = 'fingerprint_changed';
    } else {
      // 若锚点来自 salon_blind，必须核实该精确 triggerPostId 已存在真实齐卷 broadcast（失败旧 Q 永不解锁）
      const lastStage = lastRun.input?.turnContext?.stage ?? lastRun.input?.phase ?? null;
      if (lastStage === 'salon_blind') {
        const gatherBc =
          lastRun.triggerPostId && typeof store?.posts?.getGatherBroadcastForSolicit === 'function'
            ? store.posts.getGatherBroadcastForSolicit(lastRun.triggerPostId)
            : null;
        if (!gatherBc) {
          resetReason = 'prior_blind_unpublished';
        }
      }
    }
  }

  if (!resetReason) {
    return {
      mode: 'resume',
      reason: elig.reason,
      slot,
      sessionDir: expectedDir,
      staleSessionDir: null,
      resumeSessionId: pickNonEmptyString(lastRun.binding?.acpSessionId),
      resumedFromRunId: lastRun.id,
      keepSessionDir: true,
      requireExistingSessionDir: true,
      resetStaleDir: false,
      sessionKey: effectiveLockKey,
      sessionMeta: {
        sessionMode: 'persistent',
        sessionSlot: slot,
        resumedFromRunId: lastRun.id,
        sessionFingerprint: fingerprint,
        contextMode: 'full',
      },
    };
  }

  // 锚点失效或指纹变更，且全部历史持久运行已终态释放 -> 清理脏目录后重建空目录冷启
  return {
    mode: 'seed',
    reason: resetReason,
    slot,
    sessionDir: expectedDir,
    staleSessionDir: pickNonEmptyString(lastRun.binding?.sessionDir) ?? null,
    resumeSessionId: null,
    resumedFromRunId: null,
    keepSessionDir: true,
    requireExistingSessionDir: false,
    resetStaleDir: true,
    sessionResetReason: resetReason,
    sessionKey: effectiveLockKey,
    sessionMeta: {
      sessionMode: 'persistent',
      sessionSlot: slot,
      sessionFingerprint: fingerprint,
      contextMode: 'full',
      sessionResetReason: resetReason,
    },
  };
}

/**
 * 统一安全清理门禁：
 * 仅当目标成员无活跃运行、无未释放 unknown 运行、且内存中无在途句柄时返回 true。
 * 启动前重置旧目录时显式传入 excludeRunId=当前 run.id；闭案/release 清理时绝不排除任何 Run。
 */
export function canSafelyCleanupMemberSessionDir({
  caseRecord,
  memberId,
  activeHandleRunIds = null,
  excludeRunId = null,
} = {}) {
  if (!caseRecord || !memberId) return false;
  const runs = Array.isArray(caseRecord.runs) ? caseRecord.runs : [];
  for (const r of runs) {
    if (!r || r.memberId !== memberId || r.id === excludeRunId) continue;
    if (isActiveRunStatus(r.status)) return false;
    if (r.status === 'unknown' && r.releasedAt === null) return false;
    if (activeHandleRunIds && typeof activeHandleRunIds.has === 'function' && activeHandleRunIds.has(r.id)) {
      return false;
    }
  }
  return true;
}

/**
 * 沿 resumedFromRunId 回溯当前连续持久会话链，收集链内全部 Run ID 与已完整阅读/本链自产的答卷 postId 集合。
 * 定向查询 store.posts（避开 caseRecord.posts 默认 100 帖分页截断），且严格排除非本链的临时 ask_reply 发言。
 */
export function collectSessionChainProvenance({ caseRecord, anchorRunId, memberId, store = null } = {}) {
  const chainRunIds = new Set();
  const seenReplyPostIds = new Set();
  const deliveredSourceKeys = new Set();
  if (!caseRecord || !anchorRunId) {
    return { chainRunIds, seenReplyPostIds, deliveredSourceKeys };
  }
  const runsById = new Map();
  for (const r of Array.isArray(caseRecord.runs) ? caseRecord.runs : []) {
    if (r && r.id) runsById.set(r.id, r);
  }

  let cursor = anchorRunId;
  while (cursor && !chainRunIds.has(cursor)) {
    const run = runsById.get(cursor);
    if (!run || (memberId && run.memberId !== memberId)) break;
    chainRunIds.add(run.id);
    const delivered = run.binding?.deliveredReplyPostIds;
    if (Array.isArray(delivered)) {
      for (const rawId of delivered) {
        if (Number.isSafeInteger(rawId) && rawId >= 1) {
          seenReplyPostIds.add(rawId);
        }
      }
    }
    const deliveredSrcId = pickNonEmptyString(run.binding?.deliveredSourceRunId);
    if (deliveredSrcId) {
      const deliveredSrcMode = run.binding?.deliveredSourceMode === 'changes' ? 'changes' : 'default';
      deliveredSourceKeys.add(`${deliveredSrcId}:${deliveredSrcMode}`);
    }
    cursor = pickNonEmptyString(run.binding?.resumedFromRunId) ?? null;
  }

  let replyPosts = [];
  if (caseRecord.id && typeof store?.posts?.listPostsByCaseAndKind === 'function') {
    replyPosts = store.posts.listPostsByCaseAndKind(caseRecord.id, 'reply', { viewer: 'internal_gather' });
  } else if (Array.isArray(caseRecord.posts)) {
    replyPosts = caseRecord.posts.filter((p) => p?.kind === 'reply');
  }
  for (const p of replyPosts) {
    if (!p || !Number.isSafeInteger(p.id) || p.id < 1) continue;
    if (p.fromMember === memberId && p.sourceRunId && chainRunIds.has(p.sourceRunId)) {
      seenReplyPostIds.add(p.id);
    }
  }

  return { chainRunIds, seenReplyPostIds, deliveredSourceKeys };
}

/**
 * 过滤掉已在连续会话链内完整交付或由本链自产的答卷（须置于候选答卷与回退解析完成之后调用）。
 */
export function filterDeltaReplies(replies, seenReplyPostIds) {
  if (!Array.isArray(replies) || replies.length === 0) return [];
  if (!(seenReplyPostIds instanceof Set) || seenReplyPostIds.size === 0) return replies;
  return replies.filter((r) => {
    const rawId = r?.id ?? r?.postId ?? r?.payload?.postId ?? null;
    const pid =
      typeof rawId === 'number'
        ? (Number.isSafeInteger(rawId) && rawId >= 1 ? rawId : null)
        : (typeof rawId === 'string' && /^[1-9][0-9]*$/.test(rawId.trim()) ? Number(rawId.trim()) : null);
    if (pid === null) return true;
    return !seenReplyPostIds.has(pid);
  });
}

/**
 * 已关闭委托的成员持久会话目录安全回收（逐成员过安全门禁，非致命，绝不触碰未释放 unknown）。
 */
export function cleanupClosedCaseSessionDirs({
  caseRecord,
  worktreeManager = null,
  activeHandleRunIds = null,
  targetMemberId = null,
} = {}) {
  if (!caseRecord || caseRecord.state !== 'closed') return [];
  if (typeof worktreeManager?.cleanupMemberSessionDir !== 'function') return [];
  const members = Array.isArray(caseRecord.members) ? caseRecord.members : [];
  const cleaned = [];
  for (const m of members) {
    if (!m?.id) continue;
    if (targetMemberId && m.id !== targetMemberId) continue;
    const slot = resolveMemberSlot(caseRecord, m.id);
    if (!slot) continue;
    const dirLockKey = buildAgyMemberSessionLockKey(caseRecord.id, slot);
    const persistentRuns = listMemberPersistentRuns(caseRecord, m.id, dirLockKey);
    if (persistentRuns.length === 0) continue;
    if (!canSafelyCleanupMemberSessionDir({ caseRecord, memberId: m.id, activeHandleRunIds })) {
      continue;
    }
    const storedDir = [...persistentRuns]
      .reverse()
      .map((r) => pickNonEmptyString(r.binding?.sessionDir))
      .find(Boolean) ?? null;
    if (!storedDir) continue;
    try {
      worktreeManager.cleanupMemberSessionDir(caseRecord.id, slot, storedDir);
      cleaned.push({ memberId: m.id, slot });
    } catch {
      // 目录清理失败非致命（已由 worktrees 守卫拒绝非法路径或记录错位）
    }
  }
  return cleaned;
}
