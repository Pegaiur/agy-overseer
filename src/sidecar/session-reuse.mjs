// v4 跨轮次 ACP 会话复用、兼容指纹、稳定名册槽位与安全目录清理门禁（Sidecar 层纯模块）：
// 仅依赖 shared/* 与 platform/fs-security.mjs，零 adapters/store/mcp/ui 导入，零磁盘写副作用。
import {
  classifyRunIsolation,
  resolveCodexEphemeralPolicy,
  resolveRunStageAndVia,
} from '../shared/case.mjs';

export { resolveRunStageAndVia };
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  isActiveRunStatus,
  isPlainObject,
  isUnresolvedUnknownRun,
  normalizeCodexThreadKey,
  pickNonEmptyString,
} from '../shared/primitives.mjs';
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
 * 统一解析 codex-gpt 排他锁键：优先保留原始 start 显式跨案键，否则按目标线程 ID 归一化为 codex-thread: 键。
 */
export function resolveCodexEffectiveSessionKey({ explicitStartKey = null, threadId = null } = {}) {
  const explicitLockKey = normalizeCodexMemberSessionKey(explicitStartKey);
  if (explicitLockKey) return explicitLockKey;
  const normalizedThreadId = pickNonEmptyString(threadId);
  return normalizedThreadId ? normalizeCodexThreadKey(normalizedThreadId) : null;
}

function hasGatherBroadcastForSolicit({
  caseRecord = null,
  solicitPostId = null,
  store = null,
  publishingGatherSolicitPostId = null,
} = {}) {
  if (!solicitPostId) return false;
  if (
    publishingGatherSolicitPostId !== null &&
    publishingGatherSolicitPostId !== undefined &&
    solicitPostId === publishingGatherSolicitPostId
  ) {
    return true;
  }
  if (typeof store?.posts?.getGatherBroadcastForSolicit === 'function') {
    return Boolean(store.posts.getGatherBroadcastForSolicit(solicitPostId));
  }
  if (Array.isArray(caseRecord?.posts)) {
    return caseRecord.posts.some(
      (p) => p && p.kind === 'broadcast' && p.refPostId === solicitPostId,
    );
  }
  return false;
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
 * 判断某次运行是否符合跨轮持久会话自动复用资格（直接消费 shared/case.mjs 统一隔离与阶段分类）：
 * 明确区分「底层线程是否持久（persistentThread）」与「是否启用跨轮自动续聊（autoReuse / eligible）」。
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
    return {
      eligible: false,
      autoReuse: false,
      persistentThread: false,
      allowResume: false,
      allowSeed: false,
      isBlindSeed: false,
      reason: 'adapter_not_enabled',
    };
  }
  if (
    !isCodex &&
    (typeof worktreeManager?.ensureMemberSessionDir !== 'function' ||
      typeof worktreeManager?.getExpectedMemberSessionDir !== 'function')
  ) {
    return {
      eligible: false,
      autoReuse: false,
      persistentThread: false,
      allowResume: false,
      allowSeed: false,
      isBlindSeed: false,
      reason: 'no_session_dir_manager',
    };
  }

  const iso = classifyRunIsolation({ caseRecord, run, triggerPost });
  const { stage, via, template } = iso;
  const codexPolicy = isCodex
    ? resolveCodexEphemeralPolicy({
        caseRecord,
        template,
        adapter: effectiveAdapter,
        run,
        triggerPost,
      })
    : null;
  const isCodexEphemeral = Boolean(codexPolicy?.ephemeral);

  // 1. 临时答疑轮（inline / end_turn）：绝不复用或污染被问者主会话
  if (iso.isAskReply) {
    return {
      eligible: false,
      autoReuse: false,
      persistentThread: false,
      allowResume: false,
      allowSeed: false,
      isBlindSeed: false,
      isAskReply: true,
      stage,
      via,
      reason: iso.reason,
    };
  }

  // 2. 盲审与盲写隔离边界（优先于 ephemeral，保证 isBlindIsolated 不被掩盖）
  if (iso.isBlindIsolated) {
    return {
      eligible: false,
      autoReuse: false,
      persistentThread: false,
      allowResume: false,
      allowSeed: false,
      isBlindSeed: false,
      isBlindIsolated: true,
      stage,
      via,
      reason: iso.reason,
    };
  }
  if (iso.isBlindSeed) {
    if (isCodexEphemeral) {
      return {
        eligible: false,
        autoReuse: false,
        persistentThread: false,
        allowResume: false,
        allowSeed: false,
        isBlindSeed: false,
        stage,
        via,
        reason: 'ephemeral',
      };
    }
    // salon_blind 首轮独立 seed：严禁 resume，仅在成员无旧持久会话时建立种子
    return {
      eligible: true,
      autoReuse: true,
      persistentThread: true,
      allowResume: false,
      allowSeed: true,
      isBlindSeed: true,
      stage,
      via,
      reason: iso.reason,
    };
  }

  // 3. codex-gpt 临时模式（含显式 ephemeral: true 及新 single/非盲 consult 默认临时）禁用跨轮复用
  if (isCodexEphemeral) {
    return {
      eligible: false,
      autoReuse: false,
      persistentThread: false,
      allowResume: false,
      allowSeed: false,
      isBlindSeed: false,
      stage,
      via,
      reason: 'ephemeral',
    };
  }

  // 4. single 模板不启用自动跨轮复用（agy-acp 免目录维护成本；codex-gpt 显式 ephemeral: false 或传 threadId 时底层线程保持持久，仅支持离线 reconcile 与手动 threadId 续聊）
  if (template === 'single' || stage === 'single') {
    return {
      eligible: false,
      autoReuse: false,
      persistentThread: isCodex,
      allowResume: false,
      allowSeed: false,
      isBlindSeed: false,
      stage,
      via,
      reason: 'single_no_auto_reuse',
    };
  }

  // 5. 允许持久化的多轮主路径（review_loop 作者、公开 salon_turn、非盲 consult、ask_return、handover）
  if (via === 'ask_return' || via === 'handover') {
    return {
      eligible: true,
      autoReuse: true,
      persistentThread: true,
      allowResume: true,
      allowSeed: true,
      isBlindSeed: false,
      stage,
      via,
      reason: `${via}_eligible`,
    };
  }
  if (template === 'review_loop' && stage === 'implement') {
    return {
      eligible: true,
      autoReuse: true,
      persistentThread: true,
      allowResume: false,
      allowSeed: true,
      isBlindSeed: false,
      stage,
      via,
      reason: 'implement_seed',
    };
  }
  if (template === 'review_loop' && stage === 'rework') {
    return {
      eligible: true,
      autoReuse: true,
      persistentThread: true,
      allowResume: true,
      allowSeed: true,
      isBlindSeed: false,
      stage,
      via,
      reason: 'rework_eligible',
    };
  }
  if (template === 'salon' && stage === 'salon_turn') {
    return {
      eligible: true,
      autoReuse: true,
      persistentThread: true,
      allowResume: true,
      allowSeed: true,
      isBlindSeed: false,
      stage,
      via,
      reason: 'salon_turn_eligible',
    };
  }
  if (template === 'consult' && stage === 'consult') {
    return {
      eligible: true,
      autoReuse: true,
      persistentThread: true,
      allowResume: true,
      allowSeed: true,
      isBlindSeed: false,
      stage,
      via,
      reason: 'consult_eligible',
    };
  }

  return {
    eligible: false,
    autoReuse: false,
    persistentThread: false,
    allowResume: false,
    allowSeed: false,
    isBlindSeed: false,
    stage,
    via,
    reason: 'stage_not_eligible',
  };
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
 * 共享纯判定辅助：统一 codex-gpt 预留与启动两阶段的续聊候选筛选、prior_blind_unpublished 检查与指纹比对。
 * - 预留阶段不传 fingerprint（尚未确定最终 workspaceDir），仍完整执行状态、锚点、显式线程覆盖与盲写公开检查；
 * - 启动阶段传入 fingerprint，额外校验跨轮配置与目录指纹一致性。
 */
export function evaluateCodexResumeCandidate({
  caseRecord,
  member,
  run = null,
  triggerPost = null,
  adapter = 'codex-gpt',
  elig = null,
  priorRuns = null,
  fingerprint = null,
  store = null,
  publishingGatherSolicitPostId = null,
  excludeRunId = run?.id ?? null,
} = {}) {
  const effectiveAdapter = pickNonEmptyString(adapter, run?.adapter, member?.adapter);
  if (effectiveAdapter !== 'codex-gpt') {
    return {
      handled: false,
      canResume: false,
      resetReason: null,
      anchorRun: null,
      anchorThreadId: null,
      anchorTurnId: null,
      resumeLockKey: null,
    };
  }
  const effectiveElig =
    elig ??
    classifySessionEligibility({
      caseRecord,
      member,
      run,
      triggerPost,
      adapter: effectiveAdapter,
    });
  if (!effectiveElig.autoReuse || effectiveElig.isBlindSeed) {
    return {
      handled: false,
      canResume: false,
      resetReason: null,
      anchorRun: null,
      anchorThreadId: null,
      anchorTurnId: null,
      resumeLockKey: null,
    };
  }
  const effectivePriorRuns = Array.isArray(priorRuns)
    ? priorRuns
    : listMemberPersistentRuns(caseRecord, member?.id, null, { excludeRunId });
  if (effectivePriorRuns.length === 0) {
    return {
      handled: false,
      canResume: false,
      resetReason: null,
      anchorRun: null,
      anchorThreadId: null,
      anchorTurnId: null,
      resumeLockKey: null,
    };
  }

  const lastRun = effectivePriorRuns[effectivePriorRuns.length - 1];
  const requestedRunThreadId = pickNonEmptyString(run?.input?.threadId);
  const anchorThreadId = lastRun.adapter === 'codex-gpt' ? pickNonEmptyString(lastRun.binding?.threadId) : null;
  const anchorTurnId = lastRun.adapter === 'codex-gpt' ? pickNonEmptyString(lastRun.binding?.turnId, lastRun.turnId) : null;

  let resetReason = null;
  if (!effectiveElig.allowResume) {
    resetReason = 'stage_requires_fresh_seed';
  } else if (lastRun.status !== 'completed' || lastRun.releasedAt === null) {
    resetReason = lastRun.reason === 'resume_failed' ? 'prior_resume_failed' : `prior_${lastRun.status}`;
  } else if (!anchorThreadId) {
    resetReason = 'prior_missing_thread_id';
  } else if (!anchorTurnId) {
    resetReason = 'prior_missing_turn_id';
  } else if (requestedRunThreadId && requestedRunThreadId !== anchorThreadId) {
    resetReason = 'explicit_thread_override';
  } else if (fingerprint !== null && !areSessionFingerprintsEqual(lastRun.binding?.sessionFingerprint, fingerprint)) {
    resetReason = 'fingerprint_changed';
  } else {
    const lastStage = lastRun.input?.turnContext?.stage ?? lastRun.input?.phase ?? null;
    if (
      lastStage === 'salon_blind' &&
      !hasGatherBroadcastForSolicit({
        caseRecord,
        solicitPostId: lastRun.triggerPostId,
        store,
        publishingGatherSolicitPostId,
      })
    ) {
      resetReason = 'prior_blind_unpublished';
    }
  }

  return {
    handled: true,
    canResume: !resetReason,
    resetReason,
    anchorRun: lastRun,
    anchorThreadId,
    anchorTurnId,
    resumeLockKey: !resetReason ? normalizeCodexThreadKey(anchorThreadId) : null,
  };
}

/**
 * 推导 codex-gpt 预留阶段的实际目标线程与初始绑定元数据（复用 evaluateCodexResumeCandidate 单一判定）：
 * - 无历史持久运行：handled=false，调用方沿用首次运行的 config.threadId 语义。
 * - 存在历史持久运行：严格以最新 lastRun 决定待续目标线程或冷启重置（含 prior_blind_unpublished 检查），绝不回退已过期 config.threadId。
 */
export function resolveCodexReserveTarget({
  caseRecord,
  member,
  run = null,
  triggerPost = null,
  adapter = null,
  store = null,
  publishingGatherSolicitPostId = null,
  excludeRunId = run?.id ?? null,
} = {}) {
  const candidate = evaluateCodexResumeCandidate({
    caseRecord,
    member,
    run,
    triggerPost,
    adapter: pickNonEmptyString(adapter, run?.adapter, member?.adapter),
    store,
    publishingGatherSolicitPostId,
    excludeRunId,
  });
  if (!candidate.handled) {
    return { handled: false, pendingThreadId: null, sessionResetReason: null, binding: null };
  }
  if (candidate.canResume) {
    return {
      handled: true,
      pendingThreadId: candidate.anchorThreadId,
      sessionResetReason: null,
      binding: {
        sessionMode: 'persistent',
        pendingThreadId: candidate.anchorThreadId,
      },
    };
  }
  return {
    handled: true,
    pendingThreadId: null,
    sessionResetReason: candidate.resetReason,
    binding: {
      sessionMode: 'persistent',
      sessionResetReason: candidate.resetReason,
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

  if (!elig.autoReuse) {
    const nonReuseSessionKey =
      effectiveAdapter === 'agy-acp' && !elig.isBlindIsolated
        ? explicitStartKey
        : effectiveAdapter === 'codex-gpt' && !elig.isBlindIsolated
          ? resolveCodexEffectiveSessionKey({ explicitStartKey })
          : null;
    // codex-gpt 持久单发（ephemeral: false 或传 threadId）仅关闭跨轮自动复用，底层线程仍持久，严禁标为 sessionMode:'ephemeral'
    const isManualPersistentCodex =
      effectiveAdapter === 'codex-gpt' && elig.persistentThread === true;
    return {
      mode: isManualPersistentCodex ? 'persistent_manual' : 'ephemeral',
      autoReuse: false,
      persistentThread: isManualPersistentCodex,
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
      // 自动续聊资格与显式锁键保护解耦：非盲 single / ask_reply 等仍须透传原始 start 显式 sessionKey 供跨案互斥
      sessionKey: nonReuseSessionKey,
      sessionMeta: isManualPersistentCodex
        ? null
        : (effectiveAdapter === 'agy-acp' || effectiveAdapter === 'codex-gpt'
            ? { sessionMode: 'ephemeral' }
            : null),
    };
  }

  // codex-gpt 轻量跨轮 thread/resume 规划（无磁盘会话目录，不合成 agy-dir: 键）
  if (effectiveAdapter === 'codex-gpt') {
    const explicitCodexLockKey = resolveCodexEffectiveSessionKey({ explicitStartKey });
    if (!pickNonEmptyString(caseRecord?.id)) {
      return {
        mode: 'ephemeral',
        autoReuse: false,
        persistentThread: false,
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
      (r) => isActiveRunStatus(r.status) || isUnresolvedUnknownRun(r),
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
        autoReuse: false,
        persistentThread: false,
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
        autoReuse: true,
        persistentThread: true,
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

    const candidate = evaluateCodexResumeCandidate({
      caseRecord,
      member,
      run,
      triggerPost,
      adapter: effectiveAdapter,
      elig,
      priorRuns,
      fingerprint,
      store,
      excludeRunId,
    });

    if (candidate.canResume) {
      return {
        mode: 'resume',
        autoReuse: true,
        persistentThread: true,
        reason: elig.reason,
        slot: null,
        sessionDir: null,
        staleSessionDir: null,
        resumeSessionId: candidate.anchorThreadId,
        expectedLastTurnId: candidate.anchorTurnId,
        resumedFromRunId: candidate.anchorRun.id,
        keepSessionDir: false,
        requireExistingSessionDir: false,
        resetStaleDir: false,
        sessionKey: resolveCodexEffectiveSessionKey({
          explicitStartKey,
          threadId: candidate.anchorThreadId,
        }),
        sessionMeta: {
          sessionMode: 'persistent',
          resumedFromRunId: candidate.anchorRun.id,
          sessionFingerprint: fingerprint,
          contextMode: 'full',
        },
      };
    }

    return {
      mode: 'seed',
      autoReuse: true,
      persistentThread: true,
      reason: candidate.resetReason,
      slot: null,
      sessionDir: null,
      staleSessionDir: null,
      resumeSessionId: null,
      expectedLastTurnId: null,
      resumedFromRunId: null,
      keepSessionDir: false,
      requireExistingSessionDir: false,
      resetStaleDir: false,
      sessionResetReason: candidate.resetReason,
      sessionKey: explicitCodexLockKey,
      sessionMeta: {
        sessionMode: 'persistent',
        sessionFingerprint: fingerprint,
        contextMode: 'full',
        sessionResetReason: candidate.resetReason,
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
      if (
        lastStage === 'salon_blind' &&
        !hasGatherBroadcastForSolicit({ caseRecord, solicitPostId: lastRun.triggerPostId, store })
      ) {
        resetReason = 'prior_blind_unpublished';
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
    if (isUnresolvedUnknownRun(r)) return false;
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
    const hasAgyDirLock = persistentRuns.some(
      (r) => r.adapter === 'agy-acp' && r.sessionKey === dirLockKey,
    );
    if (!storedDir && !hasAgyDirLock) continue;
    try {
      worktreeManager.cleanupMemberSessionDir(caseRecord.id, slot, storedDir);
      cleaned.push({ memberId: m.id, slot });
    } catch {
      // 目录清理失败非致命（已由 worktrees 守卫拒绝非法路径或记录错位）
    }
  }
  return cleaned;
}
