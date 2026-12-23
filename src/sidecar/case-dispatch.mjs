// Case 统一派发装配模块（Sidecar 层）：
// 装配 prepareCaseContext 中性材料、按 driver-registry 校验能力交集（不静默换档）、
// 管理 direct / 显式新建 worktree / reattachExistingWorktree，以及按条件向 ACP 注入单工具 peer-mcp。
import { resolveCodexEphemeralPolicy } from '../shared/case.mjs';
import {
  ContractError,
  ERROR_CODES,
  buildCanonicalIntentForIdempotency,
  resolveRunIsolation,
} from '../shared/contract.mjs';
import { isPlainObject, normalizeCodexThreadKey, pickNonEmptyString } from '../shared/primitives.mjs';
import { canMemberConsumeCaseThreadId } from '../shared/protocol.mjs';
import {
  DEFAULT_WORKERS_BY_ID,
  buildEffectiveWorkerRegistry,
  getDriverCapabilities,
  isValidCustomWorkerId,
  isValidRegisteredDriver,
  makeExecutionSnapshot,
  resolveEffectiveDriverPriority,
} from '../shared/workers.mjs';
import { resolveHermesMemoryKey } from '../platform/hermes-exe.mjs';
import {
  DELTA_CONTEXT_HEADER,
  buildPeerCapabilityHint,
  defaultWrapSourceContextSections,
  fallbackPrepareCaseContext,
  resolveRunThreadTitle,
  resolveTaskInstruction,
} from './case-prompt.mjs';
import { isInlinePeerEnabledForMember } from './peer.mjs';
import {
  collectSessionChainProvenance,
  filterDeltaReplies,
  normalizeCodexMemberSessionKey,
  resolveAgyPersistentSessionKey,
  resolveCodexEffectiveSessionKey,
  resolveCodexReserveTarget,
  resolveExplicitStartMemberSessionKey,
  resolveMemberSessionPlan,
  resolveRunStageAndVia,
} from './session-reuse.mjs';

export { buildPeerCapabilityHint };

function normalizeScopeList(caseRecord) {
  const scope = caseRecord?.config?.workspace?.scope;
  if (!Array.isArray(scope)) return [];
  return scope.filter((p) => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim());
}

function getCaseBaseWorkspace(caseRecord) {
  const wsCfg = isPlainObject(caseRecord?.config?.workspace) ? caseRecord.config.workspace : {};
  const cwd = (typeof wsCfg.cwd === 'string' && wsCfg.cwd.trim()) || caseRecord?.projectRoot || '';
  const checkoutRoot = (typeof wsCfg.checkoutRoot === 'string' && wsCfg.checkoutRoot.trim()) || cwd;
  const cwdRel = typeof wsCfg.cwdRel === 'string' ? wsCfg.cwdRel : '';
  const checkoutKey = typeof wsCfg.checkoutKey === 'string' && wsCfg.checkoutKey.trim()
    ? wsCfg.checkoutKey.trim()
    : null;
  const repoKey = typeof wsCfg.repoKey === 'string' && wsCfg.repoKey.trim()
    ? wsCfg.repoKey.trim()
    : null;
  const gitState =
    wsCfg.gitState === 'git' || wsCfg.gitState === 'none' || wsCfg.gitState === 'unknown'
      ? wsCfg.gitState
      : (checkoutKey && checkoutKey.toLowerCase().startsWith('git:') ? 'git' : 'unknown');
  const gitProbeAnchor = typeof wsCfg.gitProbeAnchor === 'string' && wsCfg.gitProbeAnchor.trim()
    ? wsCfg.gitProbeAnchor.trim()
    : null;
  return {
    cwd,
    checkoutRoot,
    cwdRel,
    checkoutKey,
    repoKey,
    gitState,
    ...(gitProbeAnchor ? { gitProbeAnchor } : {}),
  };
}

function resolveInlinePeerTarget({
  caseRecord,
  member,
  workerPreset = null,
  driverEffectiveCaps,
  blindReviewActive = false,
  peerServerConfig = null,
  run = null,
  triggerPost = null,
  peerDepth = null,
}) {
  const gate = isInlinePeerEnabledForMember({
    caseRecord,
    member,
    workerPreset,
    driverCaps: driverEffectiveCaps,
    blindReviewActive,
    peerDepth,
    run,
    triggerPost,
    requireCanAsk: true,
  });
  if (!gate.enabled) return null;
  if (!peerServerConfig || typeof peerServerConfig !== 'object') return null;
  const command =
    (typeof peerServerConfig.command === 'string' && peerServerConfig.command.trim()) ||
    process.execPath;
  const rawArgs = Array.isArray(peerServerConfig.args) ? peerServerConfig.args : [];
  const port = Number(peerServerConfig.port);
  const instanceId = typeof peerServerConfig.instanceId === 'string' ? peerServerConfig.instanceId.trim() : '';
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !instanceId) {
    return null;
  }
  return { command, rawArgs, port, instanceId };
}

/**
 * 构造受限单工具 peer-mcp 的 ACP mcpServers 配置（仅包含 loopback 端口/instanceId/runId/peerToken，零主持凭证）。
 * 严格要求 Case peerMode==='inline'、有效 Worker 预设 inlinePeer===true、驱动 capabilities.inlinePeer===true、
 * 当前深度未达 PEER_MAX_DEPTH 且成员 canAsk 非空同时成立。
 */
export function buildInlinePeerMcpServers({
  caseRecord,
  member = null,
  workerPreset = null,
  runId,
  driverEffectiveCaps,
  blindReviewActive = false,
  peerServerConfig = null,
  peerToken = null,
  run = null,
  triggerPost = null,
  peerDepth = null,
}) {
  if (!peerToken) return [];
  const target = resolveInlinePeerTarget({
    caseRecord,
    member,
    workerPreset,
    driverEffectiveCaps,
    blindReviewActive,
    peerServerConfig,
    run,
    triggerPost,
    peerDepth,
  });
  if (!target) return [];

  const baseArgs = target.rawArgs.map((a) => String(a));
  const hasModePeer = baseArgs.some(
    (a, idx) => a === '--mode=peer' || (a === '--mode' && baseArgs[idx + 1] === 'peer'),
  );
  return [
    {
      name: 'ovsr-peer',
      command: target.command,
      args: [
        ...baseArgs,
        ...(hasModePeer ? [] : ['--mode=peer']),
        `--peer-port=${String(target.port)}`,
        `--peer-instance-id=${target.instanceId}`,
        `--peer-run-id=${String(runId)}`,
        `--peer-token=${String(peerToken)}`,
      ],
      env: [],
    },
  ];
}

/**
 * 将实时或 Proxy 包装的 workersState 浅冻结为请求级不可变快照，消除单次 start 期间的 TOCTOU 竞态。
 */
export function snapshotWorkersState(rawState) {
  if (!rawState || typeof rawState !== 'object') {
    return buildEffectiveWorkerRegistry(null, { source: 'default' });
  }
  const byId = {};
  const rawById = rawState.byId;
  if (rawById && typeof rawById === 'object') {
    for (const [k, v] of Object.entries(rawById)) {
      byId[k] = v && typeof v === 'object' ? Object.freeze({ ...v }) : v;
    }
  }
  const rawWorkers = Array.isArray(rawState.workers)
    ? rawState.workers.map((w) => (w && typeof w === 'object' ? Object.freeze({ ...w }) : w))
    : [];
  const rawPriority = rawState.driverPriority;
  return Object.freeze({
    revision: Number.isSafeInteger(rawState.revision) ? rawState.revision : 0,
    source: typeof rawState.source === 'string' ? rawState.source : 'default',
    status: typeof rawState.status === 'string' ? rawState.status : 'ok',
    ...(Array.isArray(rawPriority) ? { driverPriority: Object.freeze([...rawPriority]) } : {}),
    workers: Object.freeze(rawWorkers),
    byId: Object.freeze(byId),
  });
}

/**
 * 为已落库的 single/dispatch 控制帖构造幂等重放专用的单槽位注册表视图：
 * 还原 T1 实际生效的 adapter，避免 T2 热改绑后重放时默认 purpose/access 推导漂移误报 REQUEST_CONFLICT。
 */
function buildDispatchReplayRegistry(store, existingCtrl, fallbackRegistry = null) {
  const payload = existingCtrl?.payload;
  if (!payload || payload.action !== 'start' || payload.template !== 'single') {
    return fallbackRegistry;
  }
  const member0 = Array.isArray(payload.intent?.members) ? payload.intent.members[0] : null;
  const origWorkerId = typeof member0?.workerId === 'string' && member0.workerId.trim()
    ? member0.workerId.trim()
    : null;
  if (!origWorkerId) return fallbackRegistry;

  let origAdapter = null;
  if (existingCtrl.caseId && typeof store?.getCase === 'function') {
    const origCase = store.getCase(existingCtrl.caseId, { viewer: 'internal_gather' });
    const runAdapter = origCase?.runs?.[0]?.adapter;
    if (isValidRegisteredDriver(runAdapter)) {
      origAdapter = runAdapter;
    }
  }
  if (!origAdapter && isValidRegisteredDriver(member0?.adapter)) {
    origAdapter = member0.adapter;
  }
  if (!origAdapter) return fallbackRegistry;

  return {
    byId: {
      [origWorkerId]: { adapter: origAdapter },
    },
  };
}

/**
 * 统一解析已落库控制帖的幂等重放上下文（先于新注册表严格校验与驱动探测，供 service.mjs 与 case-engine.mjs 共用）。
 */
export function prepareControlReplayIntent({
  store,
  input,
  kind,
  requestId = null,
  precomputedIntent = null,
  fallbackRegistry = null,
} = {}) {
  const rawReqId =
    (typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null) ??
    (input && typeof input === 'object' && !Array.isArray(input) && typeof input.requestId === 'string' && input.requestId.trim()
      ? input.requestId.trim()
      : null) ??
    (typeof precomputedIntent?.normalized?.requestId === 'string' && precomputedIntent.normalized.requestId.trim()
      ? precomputedIntent.normalized.requestId.trim()
      : null);
  const existingCtrl =
    rawReqId && typeof store?.posts?.lookupControlByRequestId === 'function'
      ? store.posts.lookupControlByRequestId(rawReqId)
      : null;
  if (!existingCtrl) return null;
  const replayIntent =
    precomputedIntent ??
    buildCanonicalIntentForIdempotency(input, {
      kind,
      ...(kind === 'dispatch'
        ? { registry: buildDispatchReplayRegistry(store, existingCtrl, fallbackRegistry) }
        : {}),
    });
  return { existingCtrl, replayIntent };
}

/**
 * 创建统一 Case 派发装配器。
 */
export function createCaseDispatcher({
  store,
  driverRegistry,
  worktreeManager = null,
  contextBuilder = null,
  instanceId,
  runsDir = null,
  dataDir = null,
  workersState = null,
  peerServerConfig = null,
  clock = () => Date.now(),
  defaultDeadlineMs = 1_800_000,
}) {
  const defaultWorkersState = workersState ?? buildEffectiveWorkerRegistry(null, { source: 'default' });
  const prepareCaseContextFn = typeof contextBuilder?.prepareCaseContext === 'function'
    ? contextBuilder.prepareCaseContext
    : fallbackPrepareCaseContext;
  const wrapSourceContextSectionsFn = typeof contextBuilder?.wrapSourceContextSections === 'function'
    ? contextBuilder.wrapSourceContextSections
    : defaultWrapSourceContextSections;

  function buildDispatcherApi(effectiveWorkersState) {
    function getWorkerPreset(member) {
      if (!member?.workerId) return null;
      const byId = effectiveWorkersState?.byId;
      if (byId && Object.hasOwn(byId, member.workerId)) {
        return byId[member.workerId];
      }
      return null;
    }

    function assertKnownWorkerPreset(member) {
      const id = member?.workerId;
      if (typeof id === 'string' && isValidCustomWorkerId(id) && !getWorkerPreset(member)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `成员 ${member.id || id} 引用的自定义预设 ${id} 不存在或已被移除，拒绝静默回退。`,
          { reason: 'worker_preset_missing', workerId: id },
        );
      }
    }

    function resolveAdapterForMember(member) {
      assertKnownWorkerPreset(member);
      if (member?.adapter) return member.adapter;
      const preset = getWorkerPreset(member);
      if (preset?.adapter) return preset.adapter;
      if (member?.workerId === 'gpt-expert') return 'codex-gpt';
      return 'agy-acp';
    }

  /**
   * P1-2：计算启动前即可确定的排他资源键（始终显式返回 { sessionKey, memoryKey, effectiveMemoryScope }）。
   * 仅作先登记后启动互斥占位，纯函数计算逻辑 memoryKey，绝不依赖 dataDir 或创建磁盘目录。
   */
  function resolvePreStartExclusiveKeys({
    caseRecord,
    member,
    run = null,
    triggerPost = null,
    adapter = null,
    workspaceInfo = null,
    publishingGatherSolicitPostId = null,
  } = {}) {
    const isBlindTrigger = Boolean(
      triggerPost?.kind === 'solicit' && triggerPost.payload?.independentReview === true,
    );
    const effectiveAdapter = adapter ?? run?.adapter ?? resolveAdapterForMember(member);
    const codexPolicy = resolveCodexEphemeralPolicy({
      caseRecord,
      run,
      triggerPost,
      adapter: effectiveAdapter,
    });
    const preset = getWorkerPreset(member);
    const effectiveMemoryScope = isBlindTrigger
      ? 'run'
      : (
          (typeof run?.input?.memoryScope === 'string' && run.input.memoryScope.trim()) ||
          member?.memoryScope ||
          preset?.memoryScope ||
          (effectiveAdapter === 'hermes-acp' ? (getDriverCapabilities('hermes-acp')?.defaultMemoryScope || 'case') : null)
        );
    const agyKeyRes = resolveAgyPersistentSessionKey({
      caseRecord,
      member,
      run,
      triggerPost,
      adapter: effectiveAdapter,
      worktreeManager,
      store,
    });
    const codexBlindSeedSessionKey = codexPolicy.isBlindSeed
      ? normalizeCodexMemberSessionKey(
          resolveExplicitStartMemberSessionKey(caseRecord, member?.id, { store, member }),
        )
      : null;
    if (isBlindTrigger) {
      return {
        sessionKey: agyKeyRes.handled && agyKeyRes.isBlindSeed
          ? agyKeyRes.sessionKey
          : codexBlindSeedSessionKey,
        memoryKey: null,
        effectiveMemoryScope,
      };
    }

    let sessionKey = agyKeyRes.handled ? agyKeyRes.sessionKey : null;
    let memoryKey = null;
    let codexReserve = { handled: false, pendingThreadId: null, sessionResetReason: null, binding: null };

    if (effectiveAdapter === 'codex-gpt') {
      if (codexPolicy.isolated) {
        if (codexPolicy.isAskReply) {
          // 强制隔离答疑轮：仅保留原始 start 显式指定的跨案 sessionKey，禁止派生线程锁键或继承持久 member.sessionKey 自锁
          const explicitStartKey = resolveExplicitStartMemberSessionKey(caseRecord, member?.id, { store, member });
          if (explicitStartKey) {
            sessionKey = normalizeCodexMemberSessionKey(explicitStartKey);
          }
        }
      } else if (codexPolicy.isBlindSeed) {
        sessionKey = codexBlindSeedSessionKey;
      } else if (codexPolicy.ephemeral) {
        // 临时模式（含 single / 非盲 consult 默认临时与显式 ephemeral: true）不推导线程锁键，仅保留原始 start 显式跨案键
        const explicitStartKey = resolveExplicitStartMemberSessionKey(caseRecord, member?.id, { store, member });
        if (explicitStartKey) {
          sessionKey = normalizeCodexMemberSessionKey(explicitStartKey);
        }
      } else {
        // 原始 start 若显式指定了跨案 sessionKey，必须优先保留，防止 reserve_keys 覆写抹除显式锁；
        // 已有历史持久运行时，预留目标线程统一由最新 lastRun 决定，绝不误占 config.threadId。
        const explicitStartKey = resolveExplicitStartMemberSessionKey(caseRecord, member?.id, { store, member });
        const explicitRunThreadId = pickNonEmptyString(run?.input?.threadId);
        codexReserve = resolveCodexReserveTarget({
          caseRecord,
          member,
          run,
          triggerPost,
          adapter: effectiveAdapter,
          store,
          publishingGatherSolicitPostId,
          excludeRunId: run?.id ?? null,
        });
        if (codexReserve.handled) {
          sessionKey = resolveCodexEffectiveSessionKey({
            explicitStartKey,
            threadId: explicitRunThreadId,
          });
        } else {
          const canInheritCaseThreadId = canMemberConsumeCaseThreadId(caseRecord, member?.id);
          const explicitThreadId =
            explicitRunThreadId ||
            (canInheritCaseThreadId ? pickNonEmptyString(caseRecord?.config?.threadId) : null) ||
            null;
          sessionKey = resolveCodexEffectiveSessionKey({
            explicitStartKey,
            threadId: explicitThreadId,
          });
        }
      }
    }

    if (
      effectiveAdapter === 'hermes-acp' &&
      (effectiveMemoryScope === 'case' || effectiveMemoryScope === 'project' || effectiveMemoryScope === 'worker')
    ) {
      const baseWs = getCaseBaseWorkspace(caseRecord);
      const ws = workspaceInfo?.workspace ?? baseWs;
      const projectKey =
        (typeof ws?.checkoutKey === 'string' && ws.checkoutKey.trim()) ||
        (typeof caseRecord?.projectId === 'string' && caseRecord.projectId.trim()) ||
        (typeof baseWs?.checkoutRoot === 'string' && baseWs.checkoutRoot.trim()) ||
        (typeof caseRecord?.projectRoot === 'string' && caseRecord.projectRoot.trim()) ||
        null;
      const workerId =
        (typeof member?.workerId === 'string' && member.workerId.trim()) ||
        (typeof member?.profile === 'string' && member.profile.trim()) ||
        'hermes-worker';
      const canCompute =
        (effectiveMemoryScope === 'case' && Boolean(caseRecord?.id)) ||
        (effectiveMemoryScope === 'project' && Boolean(projectKey)) ||
        (effectiveMemoryScope === 'worker' && Boolean(workerId));
      if (canCompute) {
        try {
          const memInfo = resolveHermesMemoryKey({
            memoryScope: effectiveMemoryScope,
            caseId: caseRecord?.id ?? null,
            memberId: member?.id ?? null,
            projectKey,
            workerId,
          });
          memoryKey = memInfo.memoryKey;
        } catch (err) {
          if (err instanceof ContractError) throw err;
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `计算 Hermes 互斥 memoryKey 失败（scope=${effectiveMemoryScope}）：${err?.message || String(err)}`,
            { reason: 'hermes_memory_key_failed' },
          );
        }
      }
    }

    // 仅当本轮非盲审（且非 Hermes run 域、且未被 agy-acp 会话复用或 codex-gpt 隔离/续聊预留接管）且未能从本轮参数推导出新键时，才回退既有显式/历史键
    if (
      !agyKeyRes.handled &&
      !codexPolicy.isolated &&
      !codexPolicy.isBlindSeed &&
      !codexPolicy.ephemeral &&
      !codexReserve.handled &&
      !sessionKey &&
      typeof member?.sessionKey === 'string' &&
      member.sessionKey.trim()
    ) {
      const rawMemberKey = member.sessionKey.trim();
      sessionKey =
        effectiveAdapter === 'codex-gpt' && !rawMemberKey.includes(':')
          ? normalizeCodexThreadKey(rawMemberKey)
          : rawMemberKey;
    }
    if (
      !memoryKey &&
      effectiveMemoryScope !== 'run' &&
      typeof member?.memoryKey === 'string' &&
      member.memoryKey.trim()
    ) {
      memoryKey = member.memoryKey.trim();
    }

    return {
      sessionKey: sessionKey ?? null,
      memoryKey: memoryKey ?? null,
      effectiveMemoryScope,
      ...(codexReserve.binding ? { binding: codexReserve.binding } : {}),
    };
  }

  function buildSnapshotForMember(member, adapterOverride = null) {
    assertKnownWorkerPreset(member);
    const adapter = adapterOverride ?? resolveAdapterForMember(member);
    const preset = getWorkerPreset(member);
    if (preset && preset.adapter === adapter) {
      return makeExecutionSnapshot(preset, effectiveWorkersState.revision ?? 0);
    }
    const caps = getDriverCapabilities(adapter);
    const workerId = member.workerId || member.id;
    let model = null;
    let thoughtLevel = null;
    let modeExtra = {};
    let accessExtra = {};
    if (adapter === 'agy-acp' && !isValidCustomWorkerId(workerId)) {
      const defaultEntry = Object.hasOwn(DEFAULT_WORKERS_BY_ID, workerId)
        ? DEFAULT_WORKERS_BY_ID[workerId]
        : null;
      if (
        defaultEntry &&
        defaultEntry.adapter === 'agy-acp' &&
        typeof defaultEntry.model === 'string' &&
        typeof defaultEntry.effort === 'string'
      ) {
        model = defaultEntry.model;
        thoughtLevel = defaultEntry.effort;
        modeExtra = { mode: 'auto' };
        accessExtra = { access: 'workspace-write' };
      } else {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `成员 ${member.id || workerId} 显式覆盖为 agy-acp，但槽位 ${workerId} 当前绑定预设并非 agy-acp 且无合法默认 agy-acp 模型/思考档位。`,
          { reason: 'agy_snapshot_model_missing', workerId },
        );
      }
    }
    return {
      snapshotVersion: 1,
      workerId,
      label: member.alias || workerId,
      registryRevision: effectiveWorkersState.revision ?? 0,
      adapter,
      role: caps?.role ?? (adapter === 'codex-gpt' ? 'gpt' : adapter === 'hermes-acp' ? 'hermes' : 'acp'),
      model,
      thoughtLevel,
      ...modeExtra,
      ...accessExtra,
      ...(member.memoryScope ? { memoryScope: member.memoryScope } : {}),
    };
  }

  /**
   * 按 driverPriority 探测可用且满足能力要求的备选驱动（仅用于报错 alternatives 推荐，严禁静默换档）。
   */
  async function resolveDriverAlternatives(excludedDriverId, request = {}) {
    const priority = resolveEffectiveDriverPriority(effectiveWorkersState?.driverPriority);
    const alternatives = [];
    for (const candidateId of priority) {
      if (candidateId === excludedDriverId) continue;
      if (typeof driverRegistry?.has === 'function' && !driverRegistry.has(candidateId)) continue;
      try {
        const candCap = await driverRegistry.resolveEffectiveCapabilities({
          driverId: candidateId,
          request,
        });
        if (candCap?.available && candCap?.ok) {
          alternatives.push(candidateId);
        }
      } catch {
        // 忽略备选探测异常，避免遮蔽主错误
      }
    }
    return alternatives;
  }

  /**
   * 按 driver-registry 校验驱动可用性与能力交集；不可用或不满足必须能力时诚实失败，绝不静默换档。
   */
  async function checkDriverForMember({ member, request = {} }) {
    assertKnownWorkerPreset(member);
    const preset = getWorkerPreset(member);
    if (preset && preset.enabled === false) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${member.id} 引用的 Worker（${member.workerId}）已被禁用，拒绝派发。`,
        { reason: 'worker_disabled', workerId: member.workerId },
      );
    }
    const adapter = resolveAdapterForMember(member);
    if (!driverRegistry || typeof driverRegistry.resolveEffectiveCapabilities !== 'function') {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, `未配置驱动注册表，无法校验驱动 ${adapter}。`);
    }
    const capRes = await driverRegistry.resolveEffectiveCapabilities({
      driverId: adapter,
      request,
    });
    if (!capRes.available) {
      const alternatives = await resolveDriverAlternatives(adapter, request);
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        `驱动 ${adapter} 当前不可用（${capRes.reason || 'unavailable'}），未执行静默换档。`,
        {
          reason: capRes.reason || 'driver_unavailable',
          warnings: capRes.warnings,
          driverId: adapter,
          alternatives,
        },
      );
    }
    if (!capRes.ok) {
      const alternatives = await resolveDriverAlternatives(adapter, request);
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        `驱动 ${adapter} 不满足请求能力（${capRes.unsatisfied.join(', ')}），未执行静默降级。`,
        {
          reason: capRes.reason || 'capability_unsupported',
          warnings: capRes.warnings,
          driverId: adapter,
          unsatisfied: capRes.unsatisfied,
          alternatives,
        },
      );
    }
    return capRes;
  }

  /**
   * 准备运行工作区：
   * - direct：直接返回主检出（写冲突留由 Store 原子锁返 BUSY，严禁静默建树）；
   * - worktree（新建）：在 SQLite 事务外调用 worktreeManager.prepareWorktree，再调用 store.bindWorkspace 登记；
   * - reattachExistingWorktree（重挂/reuse/返工/交棒）：调用 store.reattachWorkspace 并经 attachExistingWorktree 核验，保留未提交改动。
   */
  async function prepareWorkspaceBeforeReserve({
    caseRecord,
    member,
    runId = null,
    wtRunId = null,
    requireExisting = false,
    expectedSegment = null,
  }) {
    const wsConfig = caseRecord?.config?.workspace ?? { mode: 'direct' };
    const mode = wsConfig.mode || 'direct';
    const scope = normalizeScopeList(caseRecord);
    const isWrite = member?.access === 'write';
    const baseWs = getCaseBaseWorkspace(caseRecord);
    const capturedSegment = Number.isSafeInteger(expectedSegment) ? expectedSegment : caseRecord.segment;

    if (mode === 'direct') {
      return {
        mode: 'direct',
        workspaceId: null,
        workspace: {
          effectiveIsolation: 'direct',
          ...baseWs,
        },
        workspaceAttach: null,
      };
    }

    const ownedWorktree = (caseRecord.workspaces || []).find(
      (ws) => ws && ws.kind === 'worktree' && ws.ownerCaseId === caseRecord.id,
    ) ?? null;

    if (mode === 'reuse' || ownedWorktree || requireExisting) {
      const targetWs = ownedWorktree ??
        (wsConfig.workspaceId
          ? (caseRecord.workspaces || []).find((ws) => ws.id === wsConfig.workspaceId)
          : null);
      if (!targetWs) {
        if (mode === 'worktree' && !requireExisting && isWrite) {
          // 首次建树走下方分支
        } else {
          throw new ContractError(
            ERROR_CODES.NOT_FOUND,
            `委托 ${caseRecord.id} 未找到可重挂的既有工作树。`,
            { reason: 'worktree_not_found' },
          );
        }
      } else {
        if (!isWrite) {
          // 只读成员（如 blind reviewer / inline peer）不获取写锁、不重挂工作树写权
          return {
            mode,
            workspaceId: targetWs.id,
            workspace: {
              effectiveIsolation: 'direct',
              ...baseWs,
            },
            workspaceAttach: null,
          };
        }
        const alreadyOwnedByThisRun = Boolean(runId && targetWs.writerRunId === runId);
        const reattached = alreadyOwnedByThisRun
          ? targetWs
          : store.reattachWorkspace({
              caseId: caseRecord.id,
              workspaceId: targetWs.id,
            });
        const cwdRel = typeof reattached.lifecycle?.cwdRel === 'string'
          ? reattached.lifecycle.cwdRel
          : baseWs.cwdRel;
        let attachedMeta = null;
        if (worktreeManager && typeof worktreeManager.attachExistingWorktree === 'function') {
          attachedMeta = await worktreeManager.attachExistingWorktree({
            worktreePath: reattached.checkoutRoot,
            expectedCheckoutRoot: baseWs.checkoutRoot,
            cwdRel,
            baselineCommit: reattached.baseCommit,
            scope,
          });
        }
        // P1-8：异步重挂完成后校验委托仍处于原段 running，防止 pause→resume 后旧段继续推进
        if (typeof store?.getCase === 'function') {
          const curCase = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
          if (!curCase || curCase.state !== 'running' || curCase.segment !== capturedSegment) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              `委托 ${caseRecord.id} 状态或段号在重挂工作树期间已变更，取消重挂。`,
              { reason: 'state_changed_during_worktree_prepare' },
            );
          }
        }
        return {
          mode: 'reattach',
          workspaceId: reattached.id,
          workspace: {
            effectiveIsolation: 'worktree',
            checkoutRoot: baseWs.checkoutRoot,
            cwd: attachedMeta?.worktreeCwd || reattached.checkoutRoot,
            cwdRel,
            checkoutKey: baseWs.checkoutKey,
            repoKey: reattached.repoKey ?? attachedMeta?.repoKey ?? baseWs.repoKey ?? null,
            gitState: 'git',
            plannedBaselineCommit: reattached.baseCommit ?? null,
            worktreePath: reattached.checkoutRoot,
          },
          workspaceAttach: {
            worktreePath: reattached.checkoutRoot,
            expectedCheckoutRoot: baseWs.checkoutRoot,
            cwdRel,
            baselineCommit: reattached.baseCommit ?? null,
            scope,
            ...(attachedMeta?.attached === true
              ? {
                  preverified: true,
                  kind: attachedMeta.kind || reattached.kind || 'worktree',
                  worktreeCwd: attachedMeta.worktreeCwd || reattached.checkoutRoot,
                  repoKey: reattached.repoKey ?? attachedMeta.repoKey ?? baseWs.repoKey ?? null,
                }
              : {}),
          },
        };
      }
    }

    // 显式授权新建 worktree（仅写成员创建，只读成员保持 direct 读取视角）
    if (!isWrite) {
      return {
        mode: 'direct',
        workspaceId: null,
        workspace: {
          effectiveIsolation: 'direct',
          ...baseWs,
        },
        workspaceAttach: null,
      };
    }

    if (!worktreeManager || typeof worktreeManager.prepareWorktree !== 'function') {
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        '当前未配置 worktreeManager，无法按显式授权创建隔离工作树。',
        { reason: 'worktree_manager_missing' },
      );
    }

    const prepId = wtRunId || runId || `${caseRecord.id}-i1`;
    const prepared = await worktreeManager.prepareWorktree({
      projectRoot: baseWs.checkoutRoot,
      cwd: baseWs.cwd,
      runId: prepId,
      scope,
    });
    const lifecycle = {
      ...(isPlainObject(prepared.worktreeLifecycle) ? prepared.worktreeLifecycle : {}),
      cwdRel: prepared.cwdRel ?? baseWs.cwdRel ?? '',
    };
    let boundWs;
    try {
      boundWs = store.bindWorkspace({
        checkoutRoot: prepared.worktreePath,
        repoKey: prepared.repoKey ?? null,
        kind: 'worktree',
        baseCommit: prepared.baseline?.commitRef ?? null,
        ownerCaseId: caseRecord.id,
        writerRunId: null,
        attachRunId: runId || null,
        instanceId,
        expectedCaseState: 'running',
        expectedSegment: capturedSegment,
        lifecycle,
        gitState: 'git',
      });
    } catch (err) {
      if (err instanceof ContractError) {
        throw new ContractError(err.code, `${err.message}（已保留磁盘工作树：${prepared.worktreePath}）`, {
          ...(err.details || {}),
          reason: err.details?.reason || 'state_changed_during_worktree_prepare',
          preservedWorktreePath: prepared.worktreePath,
        });
      }
      throw err;
    }
    return {
      mode: 'worktree',
      workspaceId: boundWs.id,
      workspace: {
        effectiveIsolation: 'worktree',
        checkoutRoot: baseWs.checkoutRoot,
        cwd: prepared.worktreeCwd || prepared.worktreePath,
        cwdRel: prepared.cwdRel ?? baseWs.cwdRel ?? '',
        checkoutKey: baseWs.checkoutKey,
        repoKey: prepared.repoKey ?? baseWs.repoKey ?? null,
        gitState: 'git',
        plannedBaselineCommit: prepared.baseline?.commitRef ?? null,
        worktreePath: prepared.worktreePath,
      },
      // 刚建好的工作树已核验就绪，附加 preverified 避免驱动二次调用 prepareWorktree / attachExistingWorktree
      workspaceAttach: {
        worktreePath: prepared.worktreePath,
        expectedCheckoutRoot: baseWs.checkoutRoot,
        cwdRel: prepared.cwdRel ?? baseWs.cwdRel ?? '',
        baselineCommit: prepared.baseline?.commitRef ?? null,
        scope,
        preverified: true,
        kind: 'worktree',
        worktreeCwd: prepared.worktreeCwd || prepared.worktreePath,
        repoKey: prepared.repoKey ?? baseWs.repoKey ?? null,
      },
    };
  }

  /**
   * 按成员分工与可见性调用 prepareCaseContext 装配中性材料。
   */
  function prepareDispatchContext({
    caseRecord,
    member,
    run,
    triggerPost,
    deliveryPost = null,
    replies = null,
    staticGuides = [],
    deltaOptions = null,
  }) {
    const scope = normalizeScopeList(caseRecord);
    const getPostByIdInternal = (postId) =>
      postId ? store.posts.getPostById(postId, { viewer: 'internal_gather' }) : null;
    const getRepliesBySolicitInternal = (solicitId) =>
      solicitId ? store.posts.listRepliesForSolicit(solicitId, { viewer: 'internal_gather' }) : [];
    const phase = run?.input?.phase ?? triggerPost?.payload?.phase ?? null;
    const isAskReply = phase === 'ask_reply' || triggerPost?.kind === 'ask';
    const isDelta = deltaOptions?.isDelta === true;
    const chainRunIds = deltaOptions?.chainRunIds instanceof Set ? deltaOptions.chainRunIds : new Set();
    const seenReplyPostIds = deltaOptions?.seenReplyPostIds instanceof Set ? deltaOptions.seenReplyPostIds : new Set();
    const isDeliveryAuthoredByChain = (deliv) => {
      if (!isDelta || !deliv) return false;
      const srcRunId = pickNonEmptyString(deliv.sourceRunId, deliv.runId, deliv.payload?.runId);
      return Boolean(srcRunId && chainRunIds.has(srcRunId));
    };
    const buildDeltaFlags = (deliv = null) =>
      isDelta
        ? {
            omitBrief: true,
            omitScope: true,
            omitStaticGuides: true,
            omitDeliveryPatchBody: isDeliveryAuthoredByChain(deliv),
            deltaHeader: DELTA_CONTEXT_HEADER,
          }
        : {};

    if (isAskReply) {
      const refIds = Array.isArray(triggerPost?.payload?.refs)
        ? triggerPost.payload.refs
        : (Array.isArray(run?.input?.refs) ? run.input.refs : []);
      const allowedGuides = [];
      for (const rawRef of refIds) {
        const refNum = typeof rawRef === 'number' ? rawRef : (/^[1-9][0-9]*$/.test(String(rawRef)) ? Number(rawRef) : null);
        if (refNum !== null) {
          // 通过外部可见性读取引用帖，杜绝绕过盲审屏蔽
          const p = store.posts.getPostById(refNum, { viewer: 'external' });
          if (p && !p.blindPending) {
            const text = p.payload?.text || p.payload?.body || p.payload?.question || JSON.stringify(p.payload);
            allowedGuides.push({ label: `ref post #${p.id} (${p.kind})`, text: String(text) });
          }
        } else if (typeof rawRef === 'string' && rawRef.trim()) {
          allowedGuides.push({ label: 'ref', text: rawRef.trim() });
        }
      }
      return prepareCaseContextFn({
        caseRecord: { caseId: caseRecord.id, template: caseRecord.template, segment: run.segment, brief: '' },
        neutralBrief: `求助问题（来自 ${triggerPost?.fromMember || run?.input?.fromMember || '同伴'}）：${triggerPost?.payload?.question || run?.input?.question || ''}`,
        delivery: null,
        replies: [],
        staticGuides: allowedGuides,
        scope,
        runsDir,
      });
    }

    const isBlindTrigger = triggerPost?.kind === 'solicit' && triggerPost.payload?.independentReview === true;
    if (isBlindTrigger) {
      // 独立盲审：严格仅注入中性需求、裁剪后冻结交版（无作者报告正文）与可选静态指南；绝不注入任何他人答卷
      const effectiveDelivery = deliveryPost ??
        (triggerPost.payload?.deliveryPostId ? getPostByIdInternal(triggerPost.payload.deliveryPostId) : null);
      return prepareCaseContextFn({
        caseRecord: {
          caseId: caseRecord.id,
          template: caseRecord.template,
          segment: run.segment,
          brief: caseRecord.brief,
        },
        neutralBrief: caseRecord.brief,
        delivery: effectiveDelivery?.kind === 'delivery' ? effectiveDelivery : null,
        replies: [],
        staticGuides,
        scope,
        runsDir,
      });
    }

    const effectiveStage = run?.input?.turnContext?.stage ?? phase;
    if (phase === 'rework' || (phase === 'handover' && effectiveStage === 'rework')) {
      const gatherPostId =
        run?.input?.gatherPostId ??
        run?.input?.turnContext?.broadcastPostId ??
        (triggerPost?.kind === 'broadcast' ? triggerPost.id : null);
      const gatherPost = gatherPostId
        ? getPostByIdInternal(gatherPostId)
        : null;
      const validGather = gatherPost?.kind === 'broadcast' ? gatherPost : null;
      const delivRefId = run?.input?.deliveryPostId ?? run?.input?.turnContext?.deliveryPostId ?? null;
      const effectiveDelivery = deliveryPost ??
        (delivRefId
          ? getPostByIdInternal(delivRefId)
          : (validGather?.payload?.deliveryPostId
              ? getPostByIdInternal(validGather.payload.deliveryPostId)
              : (caseRecord.currentV ? getPostByIdInternal(caseRecord.currentV) : null)));
      const gatherReplies = Array.isArray(replies)
        ? replies
        : (Array.isArray(validGather?.payload?.replies)
            ? validGather.payload.replies
            : (validGather?.refPostId ? getRepliesBySolicitInternal(validGather.refPostId) : []));
      const effectiveReplies = isDelta ? filterDeltaReplies(gatherReplies, seenReplyPostIds) : gatherReplies;
      return prepareCaseContextFn({
        caseRecord,
        neutralBrief: caseRecord.brief,
        delivery: effectiveDelivery,
        replies: effectiveReplies,
        staticGuides,
        scope,
        runsDir,
        ...buildDeltaFlags(effectiveDelivery),
      });
    }

    if (phase === 'ask_return' || phase === 'salon_turn') {
      let gatherPost = triggerPost?.kind === 'broadcast' ? triggerPost : null;
      if (!gatherPost && triggerPost?.payload?.gatherPostId) {
        const gp = getPostByIdInternal(triggerPost.payload.gatherPostId);
        if (gp?.kind === 'broadcast') gatherPost = gp;
      } else if (!gatherPost && triggerPost?.refPostId) {
        const gp = getPostByIdInternal(triggerPost.refPostId);
        if (gp?.kind === 'broadcast') gatherPost = gp;
      }
      let resolvedReplies = Array.isArray(replies) && replies.length > 0
        ? replies
        : (Array.isArray(gatherPost?.payload?.replies) ? gatherPost.payload.replies : []);
      if (resolvedReplies.length === 0 && triggerPost?.payload?.prevReplyPostId) {
        const prevReply = store.posts.getPostById(triggerPost.payload.prevReplyPostId, { viewer: 'external' });
        if (prevReply && !prevReply.hidden && !prevReply.blindPending) {
          resolvedReplies = [prevReply];
        }
      }
      // P1-3：差集过滤严格置于候选答卷与回退解析完成之后，避免合法空差集被重新填满
      const effectiveReplies = isDelta ? filterDeltaReplies(resolvedReplies, seenReplyPostIds) : resolvedReplies;
      const delivRefId = run?.input?.deliveryPostId ?? run?.input?.turnContext?.deliveryPostId ?? null;
      const effectiveDelivery = deliveryPost ?? (delivRefId ? getPostByIdInternal(delivRefId) : null);
      return prepareCaseContextFn({
        caseRecord,
        neutralBrief: caseRecord.brief,
        delivery: effectiveDelivery,
        replies: effectiveReplies,
        staticGuides,
        scope,
        runsDir,
        priorityReplyPostId: triggerPost?.payload?.prevReplyPostId ?? null,
        ...buildDeltaFlags(effectiveDelivery),
      });
    }

    const baseReplies = Array.isArray(replies) ? replies : [];
    const effectiveReplies = isDelta ? filterDeltaReplies(baseReplies, seenReplyPostIds) : baseReplies;
    return prepareCaseContextFn({
      caseRecord,
      neutralBrief: caseRecord.brief,
      delivery: deliveryPost,
      replies: effectiveReplies,
      staticGuides,
      scope,
      runsDir,
      ...buildDeltaFlags(deliveryPost),
    });
  }

  /**
   * 装配传递给驱动 driver.start(spec, ctx) 的完整 spec。
   */
  function prepareRunSpec({
    caseRecord,
    run,
    member,
    triggerPost,
    deliveryPost = null,
    replies = null,
    staticGuides = [],
    workspaceInfo,
    driverEffectiveCaps,
    blindReviewActive = false,
    peerToken = null,
    issuePeerToken = null,
    requestId = null,
    effectiveInstanceId = instanceId,
    peerPort = null,
    effectiveMemoryScope: explicitMemoryScope = undefined,
  }) {
    const scope = normalizeScopeList(caseRecord);
    const workerPreset = getWorkerPreset(member);
    const isBlindTrigger = triggerPost?.kind === 'solicit' && triggerPost.payload?.independentReview === true;
    const baseWs = getCaseBaseWorkspace(caseRecord);
    const resolvedWorkspace = workspaceInfo?.workspace ?? {
      effectiveIsolation: 'direct',
      ...baseWs,
    };
    const effectiveWorkspaceDir =
      resolvedWorkspace.worktreeCwd ||
      resolvedWorkspace.worktreePath ||
      resolvedWorkspace.cwd ||
      baseWs.cwd ||
      caseRecord.projectRoot;
    const effectiveExecution = {
      ...(workerPreset || {}),
      ...(run.execution || {}),
      adapter: run.adapter,
    };
    const sessionPlan = resolveMemberSessionPlan({
      caseRecord,
      member,
      run,
      triggerPost,
      execution: effectiveExecution,
      workspaceDir: effectiveWorkspaceDir,
      worktreeManager,
      store,
      excludeRunId: run.id,
    });

    const isDeltaContext = sessionPlan.mode === 'resume' && Boolean(sessionPlan.resumedFromRunId);
    const chainProvenance = isDeltaContext
      ? collectSessionChainProvenance({
          caseRecord,
          anchorRunId: sessionPlan.resumedFromRunId,
          memberId: member.id,
          store,
        })
      : { chainRunIds: new Set(), seenReplyPostIds: new Set(), deliveredSourceKeys: new Set() };

    const caseContext = prepareDispatchContext({
      caseRecord,
      member,
      run,
      triggerPost,
      deliveryPost,
      replies,
      staticGuides,
      deltaOptions: isDeltaContext
        ? {
            isDelta: true,
            chainRunIds: chainProvenance.chainRunIds,
            seenReplyPostIds: chainProvenance.seenReplyPostIds,
          }
        : null,
    });

    const deliveredReplyPostIds = Array.isArray(caseContext?.deliveredReplyPostIds)
      ? caseContext.deliveredReplyPostIds
      : [];
    if (sessionPlan.sessionMeta && (sessionPlan.mode === 'seed' || sessionPlan.mode === 'resume')) {
      sessionPlan.sessionMeta = {
        ...sessionPlan.sessionMeta,
        contextMode: isDeltaContext ? 'delta' : 'full',
        deliveredReplyPostIds,
      };
    }

    const effectivePeerCfg = peerServerConfig
      ? {
          ...peerServerConfig,
          instanceId: peerServerConfig.instanceId || effectiveInstanceId,
          ...(peerPort !== null ? { port: peerPort } : {}),
        }
      : null;

    const peerTarget = resolveInlinePeerTarget({
      caseRecord,
      member,
      workerPreset,
      driverEffectiveCaps,
      blindReviewActive,
      peerServerConfig: effectivePeerCfg,
      run,
      triggerPost,
    });
    const effectivePeerToken = peerTarget
      ? (peerToken ?? (typeof issuePeerToken === 'function' ? issuePeerToken() : null))
      : null;
    const mcpServers = peerTarget && effectivePeerToken
      ? buildInlinePeerMcpServers({
          caseRecord,
          member,
          workerPreset,
          runId: run.id,
          driverEffectiveCaps,
          blindReviewActive,
          peerServerConfig: effectivePeerCfg,
          peerToken: effectivePeerToken,
          run,
          triggerPost,
        })
      : [];
    const hasInlinePeerMcp = mcpServers.length > 0;

    const wrapped = wrapSourceContextSectionsFn(caseContext);
    const hasBriefInContext = Boolean(
      !isDeltaContext &&
      wrapped &&
      typeof caseRecord?.brief === 'string' &&
      caseRecord.brief.trim().length > 0 &&
      wrapped.includes('[委托简报]'),
    );
    const taskInstruction = resolveTaskInstruction({
      caseRecord,
      member,
      triggerPost,
      run,
      blindReviewActive,
      hasInlinePeerMcp,
      isDelta: isDeltaContext,
      hasBriefInContext,
    });
    const rawPrompt = wrapped ? `${wrapped}\n\n${taskInstruction}` : taskInstruction;

    const project = {
      projectId: caseRecord.projectId,
      root: baseWs.checkoutRoot,
      workspace: resolvedWorkspace,
    };

    // P1-2：优先透传 resolvePreStartExclusiveKeys 返回的 effectiveMemoryScope；独立盲审 Run 强制 run 域且不透传 threadId
    const effectiveMemoryScope = isBlindTrigger
      ? 'run'
      : (explicitMemoryScope !== undefined
          ? explicitMemoryScope
          : (member.memoryScope ?? workerPreset?.memoryScope ?? null));

    // P1-13：贯通 sourceRunId / sourceMode（按外部可见性规则读取来源 Run，严禁读未公开盲审）；
    // 续轮 delta 仅当连续会话链中已实际完整交付该 Case 级 sourceRun（同 mode）时才省略，上游未完成/缺失/截断时须继续解析
    const rawCaseSourceRunId = caseRecord.config?.sourceRunId ?? null;
    const rawRunSourceRunId = run.input?.sourceRunId ?? null;
    const caseSourceMode = caseRecord.config?.sourceMode === 'changes' ? 'changes' : 'default';
    const omitCaseSourceRun =
      isDeltaContext &&
      !rawRunSourceRunId &&
      Boolean(rawCaseSourceRunId) &&
      chainProvenance.deliveredSourceKeys.has(`${rawCaseSourceRunId}:${caseSourceMode}`);
    const sourceRunId = omitCaseSourceRun ? null : (rawRunSourceRunId ?? rawCaseSourceRunId ?? null);
    const sourceMode = omitCaseSourceRun ? null : (run.input?.sourceMode ?? caseRecord.config?.sourceMode ?? null);
    let sourceRun = null;
    let blockedSourceContext = null;
    if (sourceRunId) {
      const rawSourceRun = store.getRun(sourceRunId, { viewer: 'external' });
      if (rawSourceRun) {
        if (rawSourceRun.blindPending === true || rawSourceRun.hidden === true) {
          blockedSourceContext = {
            ok: false,
            reason: 'blind_review_pending',
            message: '引用的来源运行尚处于未公开盲审中，禁止作为来源材料读取。',
          };
        } else {
          const srcCase = store.getCase(rawSourceRun.caseId, { viewer: 'external', includeRuns: false });
          const srcWs = rawSourceRun.workspaceId && Array.isArray(srcCase?.workspaces)
            ? srcCase.workspaces.find((w) => w.id === rawSourceRun.workspaceId) ?? null
            : null;
          const srcBaseWs = srcCase ? getCaseBaseWorkspace(srcCase) : null;
          const isolation =
            rawSourceRun.input?.isolation === 'worktree' ||
            rawSourceRun.binding?.workspace?.effectiveIsolation === 'worktree' ||
            srcWs?.kind === 'worktree' ||
            (srcCase?.config?.workspace?.mode === 'worktree' && rawSourceRun.access === 'write')
              ? 'worktree'
              : (resolveRunIsolation(rawSourceRun) ?? 'direct');
          sourceRun = {
            runId: rawSourceRun.id,
            status: rawSourceRun.status,
            reason: rawSourceRun.reason ?? null,
            isolation,
            title: srcCase?.title ?? null,
            projectId: srcCase?.projectId ?? null,
            projectRoot: srcCase?.projectRoot ?? null,
            checkoutRoot: srcBaseWs?.checkoutRoot ?? srcCase?.projectRoot ?? null,
            checkoutKey: srcBaseWs?.checkoutKey ?? null,
            worktree: rawSourceRun.binding?.worktree ?? (srcWs?.kind === 'worktree' ? srcWs.checkoutRoot : null),
            result: isPlainObject(rawSourceRun.result) ? rawSourceRun.result : {},
          };
        }
      }
    }

    const codexPolicy = resolveCodexEphemeralPolicy({
      caseRecord,
      run,
      triggerPost,
      adapter: run.adapter,
    });
    const sanitizedRunInput = { ...(run.input || {}) };
    if (isBlindTrigger || codexPolicy.isolated) {
      delete sanitizedRunInput.threadId;
    }
    if (run.adapter === 'codex-gpt' && codexPolicy.ephemeral) {
      delete sanitizedRunInput.ephemeral;
    }
    const explicitRunThreadId = pickNonEmptyString(sanitizedRunInput.threadId);
    const hasExplicitRunThreadId = Boolean(explicitRunThreadId);
    const isCodexResetSeed =
      run.adapter === 'codex-gpt' &&
      sessionPlan.mode === 'seed' &&
      Boolean(sessionPlan.sessionResetReason);
    const canInheritCaseThreadId = canMemberConsumeCaseThreadId(caseRecord, member?.id);
    const suppressCaseThreadId =
      isBlindTrigger ||
      codexPolicy.suppressCaseThreadId ||
      hasExplicitRunThreadId ||
      isCodexResetSeed ||
      !canInheritCaseThreadId;
    const forceCodexEphemeral =
      run.adapter === 'codex-gpt' &&
      (codexPolicy.ephemeral ||
        (sessionPlan.mode === 'ephemeral' && sessionPlan.reason === 'salon_blind_prior_exists')) &&
      !hasExplicitRunThreadId;
    const isCodexAutoResume =
      run.adapter === 'codex-gpt' &&
      sessionPlan.mode === 'resume' &&
      Boolean(sessionPlan.resumeSessionId) &&
      (!explicitRunThreadId || explicitRunThreadId === sessionPlan.resumeSessionId);

    const effectiveImagePaths =
      Array.isArray(caseRecord.config?.imagePaths) && caseRecord.config.imagePaths.length > 0
        ? caseRecord.config.imagePaths
        : (Array.isArray(sanitizedRunInput.imagePaths) && sanitizedRunInput.imagePaths.length > 0
            ? sanitizedRunInput.imagePaths
            : null);

    const spec = {
      runId: run.id,
      caseId: caseRecord.id,
      memberId: member.id,
      requestId: requestId || `case.${caseRecord.id}.${run.id}`,
      adapter: run.adapter,
      executionProfile: {
        ...(run.execution || {}),
        adapter: run.adapter,
        profile: member.workerId,
        ...(effectiveMemoryScope ? { memoryScope: effectiveMemoryScope } : {}),
      },
      input: {
        ...sanitizedRunInput,
        title: resolveRunThreadTitle(caseRecord, member),
        purpose: run.purpose,
        access: run.access,
        profile: member.workerId,
        prompt: taskInstruction,
        isolation: resolvedWorkspace.effectiveIsolation,
        ...(scope.length > 0 ? { scope } : {}),
        ...(effectiveImagePaths ? { imagePaths: effectiveImagePaths } : {}),
        ...(!suppressCaseThreadId && caseRecord.config?.threadId ? { threadId: caseRecord.config.threadId } : {}),
        ...(isCodexAutoResume ? { threadId: sessionPlan.resumeSessionId } : {}),
        ...(forceCodexEphemeral && !isCodexAutoResume ? { ephemeral: true } : {}),
        ...(sourceRunId ? { sourceRunId } : {}),
        ...(sourceMode ? { sourceMode } : {}),
        ...(effectiveMemoryScope ? { memoryScope: effectiveMemoryScope } : {}),
      },
      ...(effectiveImagePaths
        ? { images: effectiveImagePaths.map((p) => (typeof p === 'string' ? { path: p } : p)) }
        : {}),
      project,
      workspace: resolvedWorkspace,
      ...(workspaceInfo?.workspaceAttach ? { workspaceAttach: workspaceInfo.workspaceAttach } : {}),
      caseContext,
      caseContextEmbeddedInRawPrompt: Boolean(wrapped),
      ...(blockedSourceContext ? { sourceContext: blockedSourceContext } : {}),
      ...(sourceRun ? { sourceRun } : {}),
      rawPrompt,
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
      ...(effectiveMemoryScope ? { memoryScope: effectiveMemoryScope } : {}),
      ...(isCodexAutoResume && sessionPlan.expectedLastTurnId ? { expectedLastTurnId: sessionPlan.expectedLastTurnId } : {}),
      ...(sessionPlan.sessionKey ? { sessionKey: sessionPlan.sessionKey } : {}),
      ...(sessionPlan.sessionMeta ? { sessionMeta: sessionPlan.sessionMeta } : {}),
      runsDir,
      instanceId: effectiveInstanceId,
      // codex-gpt 使用单向活跃度等待，不强写固定超时截止；其余驱动按 defaultDeadlineMs 写入 deadlineAt
      deadlineAt: run.adapter === 'codex-gpt' ? null : clock() + defaultDeadlineMs,
    };

    return { spec, caseContext, mcpServers, inlinePeerActive: hasInlinePeerMcp, sessionPlan };
  }

    return {
      getWorkerPreset,
      resolveAdapterForMember,
      resolvePreStartExclusiveKeys,
      buildSnapshotForMember,
      checkDriverForMember,
      prepareWorkspaceBeforeReserve,
      prepareDispatchContext,
      prepareRunSpec,
      snapshotWorkersState: () => snapshotWorkersState(effectiveWorkersState),
      withWorkersState: (nextWorkersState) => buildDispatcherApi(snapshotWorkersState(nextWorkersState)),
    };
  }

  return buildDispatcherApi(defaultWorkersState);
}
