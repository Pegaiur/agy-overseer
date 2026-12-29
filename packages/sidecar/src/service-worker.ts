// packages/sidecar/src/service-worker.ts — Sidecar V6 Worker 编排（create / continue / retire / release）

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  assertOptionalConversationId,
  extractActorConversationId,
  extractReuseWorkspaceId,
  inferDispatchDefaultPurpose,
  isV6WorkerCaseConfig,
  normalizeValidatedSources,
  resolveEffectiveWorkspaceOption,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
  type DriverCapabilitiesRequirement,
  type DriverProbeResult,
  type DriverRegistryPort,
  type RawCaseSourceInput,
  type RunAccess,
  type WorkerExecutionSnapshot,
  type WorkerSlotSpec,
  type WorkspaceDispatchMode,
  type WorkspaceKind,
  type WorkspaceProbeResult,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import { foldFrozenCwdKey, realpathSafe } from '@ovsr/platform';
import type { StoreHandle } from '@ovsr/store';
import type { CaseEngine } from './case-engine.ts';
import {
  resolveProjectIdForRepo,
  type WorktreeManager,
} from './dispatch-context.ts';
import { validateWorkspaceSelectors } from './service-workspace.ts';
import { computeHermesReservationMemoryKey } from './session-wiring.ts';
import {
  WorkersConfigLoader,
  assertDirectAdapterCapabilitiesAndThrow,
  isWorkerSlotSelector,
  resolveWorkerAndBuildSnapshot,
} from './workers.ts';
import {
  resolveFrozenWorkerContinueWorkspace,
  resolveReuseStartWorkspaceCoords,
} from './workspace-coords.ts';

function asOptStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asOptNum(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function asOptStrArr(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function isSlotSelectorName(value: string): boolean {
  return isWorkerSlotSelector(value);
}

/**
 * 判断 dispatch 请求是否命中 V6 Worker 编排形态（W2 与既有 V5 dispatch 并存，零破坏既有测试）：
 * - action === 'retire' | 'release'；
 * - 显式传入布尔 keep 字段；
 * - 传入指向运行期实体 ID 的 workerId（wrk-* 或库内已存在的 Case/Worker 行且非配置槽位/驱动名）。
 */
export function isV6WorkerDispatchRequest(
  input: Record<string, unknown>,
  store: StoreHandle,
): boolean {
  const action = asOptStr(input['action']);
  if (action === 'retire' || action === 'release') return true;
  if (typeof input['keep'] === 'boolean') return true;
  const rawWorkerId = asOptStr(input['workerId']);
  if (!rawWorkerId) return false;
  if (isSlotSelectorName(rawWorkerId)) return false;
  if ((CANONICAL_DRIVER_IDS as readonly string[]).includes(rawWorkerId)) return false;
  if (rawWorkerId.startsWith('wrk-')) return true;
  return store.queryCaseStatus(rawWorkerId) !== null;
}

export interface HandleV6WorkerDispatchEnv {
  readonly input: Record<string, unknown>;
  readonly sessionRoot?: string;
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly engine: CaseEngine;
  readonly store: StoreHandle;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader: WorkersConfigLoader;
  readonly worktreeManager?: WorktreeManager;
  readonly runsDir?: string;
  readonly probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly resolveWorkspacePath: (
    input: Record<string, unknown>,
    sessionRoot?: string,
  ) => Promise<{ readonly cwd: string; readonly explicitProjectId?: string }>;
  readonly hasExplicitWorkspaceSelector: (input: Record<string, unknown>, sessionRoot?: string) => boolean;
  readonly assertNotDraining: () => void;
}

/** 处理 V6 overseer_dispatch 全动作：retire / release / 按 workerId 续问 / 创建单发或持久 Worker。 */
export async function handleV6WorkerDispatch(env: HandleV6WorkerDispatchEnv): Promise<unknown> {
  const { input, store, engine } = env;
  const action = asOptStr(input['action']);

  if (action === 'retire') {
    const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
    const workerId = asOptStr(input['workerId']);
    if (!workerId) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'dispatch(retire) 必须指定 workerId。', {
        reason: 'missing_worker_id',
      });
    }
    const res = store.retireWorker({
      requestId,
      workerId,
      expectedRevision: asOptNum(input['expectedRevision']),
      reason: asOptStr(input['reason']),
    });
    if (!res.replayed) {
      engine.cleanupClosedEntityDirs(workerId);
    }
    return res;
  }

  if (action === 'release') {
    const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
    const runId = asOptStr(input['runId']);
    if (!runId) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'dispatch(release) 必须指定 runId。', {
        reason: 'missing_run_id',
      });
    }
    return engine.releaseRun({
      requestId,
      runId,
      caseId: asOptStr(input['caseId']),
      workspaceId: asOptStr(input['workspaceId']),
      expectedRevision: asOptNum(input['expectedRevision']),
      confirmedStopped: asOptBool(input['confirmedStopped']),
      reason: asOptStr(input['reason']),
      note: asOptStr(input['note']),
    });
  }

  const rawWorkerId = asOptStr(input['workerId']);
  const isContinuationTarget =
    rawWorkerId !== undefined &&
    !isSlotSelectorName(rawWorkerId) &&
    !(CANONICAL_DRIVER_IDS as readonly string[]).includes(rawWorkerId) &&
    (rawWorkerId.startsWith('wrk-') || store.queryCaseStatus(rawWorkerId) !== null);

  if (isContinuationTarget) {
    return await handleContinueV6Worker(env, rawWorkerId);
  }
  return await handleCreateV6Worker(env);
}

async function handleContinueV6Worker(
  env: HandleV6WorkerDispatchEnv,
  workerId: string,
): Promise<unknown> {
  const { input, store, engine, drivers, workersLoader, runsDir, probeWorkspaceFn, assertNotDraining } = env;
  const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
  const brief = asOptStr(input['brief']);
  if (!brief) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '续问 Worker 必须提供非空 brief。', {
      reason: 'missing_brief',
    });
  }

  const existingDetail = store.queryCaseDetailAllPosts(workerId, { viewer: 'internal_gather' });
  if (!existingDetail) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Worker 实例：${workerId}`, {
      reason: 'worker_not_found',
      details: { workerId },
    });
  }
  if (!isV6WorkerCaseConfig(existingDetail.config)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `目标 ${workerId} 不是 V6 Worker 实例（历史 V5 Case 不支持按 workerId 续问）。`,
      { reason: 'not_a_v6_worker', details: { workerId } },
    );
  }

  const rawMode = input['mode'];
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || rawMode.trim().length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 mode 必须为非空字符串。', {
        reason: 'invalid_field_value',
        details: { field: 'mode' },
      });
    }
    const modeLower = rawMode.trim().toLowerCase();
    if (modeLower === 'any' || modeLower === 'all') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `字段 mode 仅用于驱动运行模式覆盖，禁止传入等待模式保留字 "${rawMode.trim()}"。`,
        { reason: 'reserved_wait_mode', details: { field: 'mode' } },
      );
    }
  }

  // 恢复 Worker 原独立运行的冻结工作区（严禁消费调用方隐式 sessionRoot 重探或写死 workspaceKind='direct'）
  const explicitSelectors = validateWorkspaceSelectors(input);
  const {
    cwd,
    workspace,
    workspaceKind,
    workspaceId,
    baseCommit,
    sourceTargetRoot,
    sourceTargetKey,
  } = await resolveFrozenWorkerContinueWorkspace({
    store,
    workerId,
    existingDetail,
    hasExplicitSelector: Boolean(explicitSelectors.explicitPath || explicitSelectors.explicitProjectId),
    resolveExplicitPath: () => env.resolveWorkspacePath(input, undefined),
    probeWorkspaceFn,
  });

  const rawSources = input['sources'] as readonly RawCaseSourceInput[] | undefined;
  const normalizedSources = rawSources ? normalizeValidatedSources(rawSources) : undefined;
  const resolvedSources =
    normalizedSources && normalizedSources.length > 0
      ? store.freezeCaseSources({
          sources: normalizedSources,
          targetCheckoutRoot: sourceTargetRoot,
          ...(sourceTargetKey ? { targetCheckoutKey: sourceTargetKey } : {}),
          runsDir,
        })
      : undefined;

  const sole = existingDetail.members[0] ?? {};
  const adapter =
    typeof sole['adapter'] === 'string' && sole['adapter'].length > 0
      ? sole['adapter']
      : 'agy-acp';
  const profile =
    typeof sole['profile'] === 'string' && sole['profile'].length > 0
      ? sole['profile']
      : adapter;
  const imagePaths = asOptStrArr(input['imagePaths']);
  if (imagePaths && imagePaths.length > 0) {
    const loadedWorkers = await workersLoader.loadHot();
    await assertDirectAdapterCapabilitiesAndThrow({
      config: loadedWorkers.config,
      drivers,
      adapter,
      excludeWorkerId: '',
      requiredCapabilities: { supportsImages: true },
      probeCache: new Map(),
    });
  }

  const runId = `run-${crypto.randomUUID()}`;
  const explicitMemoryKey = asOptStr(input['memoryKey']);
  const inputMemoryScope =
    input['memoryScope'] === null ? null : asOptStr(input['memoryScope']);
  let continueMemoryKey: string | undefined = explicitMemoryKey;
  if (adapter === 'hermes-acp') {
    const snapsObj = existingDetail.config['memberExecutionSnapshots'];
    const soleSnap =
      snapsObj && typeof snapsObj === 'object' && !Array.isArray(snapsObj)
        ? ((snapsObj as Record<string, unknown>)['m1'] as Record<string, unknown> | undefined)
        : undefined;
    const presetMemScope =
      typeof soleSnap?.['memoryScope'] === 'string' ? soleSnap['memoryScope'] : null;
    const memberMemScope =
      sole['memoryScope'] === null || typeof sole['memoryScope'] === 'string'
        ? (sole['memoryScope'] as string | null)
        : undefined;
    const soleExplicitKey =
      typeof existingDetail.config['explicitMemoryKey'] === 'string' &&
      existingDetail.config['explicitMemoryKey'].trim().length > 0
        ? existingDetail.config['explicitMemoryKey'].trim()
        : typeof sole['explicitMemoryKey'] === 'string' && sole['explicitMemoryKey'].trim().length > 0
          ? sole['explicitMemoryKey'].trim()
          : null;
    continueMemoryKey =
      computeHermesReservationMemoryKey({
        runId,
        caseId: workerId,
        memberId: 'm1',
        adapter,
        workerId: profile,
        checkoutKey: workspace.checkoutKey,
        projectId: existingDetail.projectId,
        cwd,
        independentBlind: false,
        explicitMemoryKey: explicitMemoryKey ?? soleExplicitKey,
        runMemoryScope: inputMemoryScope,
        memberMemoryScope: memberMemScope,
        presetMemoryScope: presetMemScope,
      }).memoryKey ?? undefined;
  }

  assertNotDraining();
  const res = store.continueWorkerDispatch({
    requestId,
    instanceId: engine.instanceId,
    workerId,
    runId,
    brief,
    frozenCwd: foldFrozenCwdKey(cwd),
    workspace,
    ...(workspaceId ? { workspaceId } : {}),
    workspaceKind,
    ...(baseCommit !== undefined ? { baseCommit } : {}),
    keep: asOptBool(input['keep']),
    model: asOptStr(input['model']),
    thoughtLevel: asOptStr(input['thoughtLevel']),
    mode: asOptStr(input['mode']),
    threadId: asOptStr(input['threadId']),
    ...(continueMemoryKey !== undefined ? { memoryKey: continueMemoryKey } : {}),
    explicitMemoryKey: explicitMemoryKey ?? null,
    ...(inputMemoryScope !== undefined ? { memoryScope: inputMemoryScope } : {}),
    entryPaths: asOptStrArr(input['entryPaths']),
    imagePaths,
    scope: asOptStrArr(input['scope']),
    ...(normalizedSources ? { sources: normalizedSources } : {}),
    ...(resolvedSources ? { resolvedSources } : {}),
  });
  if (!res.replayed) {
    engine.launchStoredRun(res.runId);
  }
  return res;
}

async function handleCreateV6Worker(env: HandleV6WorkerDispatchEnv): Promise<unknown> {
  const {
    input,
    sessionRoot,
    actor,
    engine,
    store,
    drivers,
    workersLoader,
    worktreeManager,
    runsDir,
    probeWorkspaceFn,
    resolveWorkspacePath,
    assertNotDraining,
  } = env;

  const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
  const brief = asOptStr(input['brief']);
  if (!brief) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'dispatch 必须提供非空 brief。', {
      reason: 'missing_brief',
    });
  }
  const keep = asOptBool(input['keep']) === true;
  const rawProfile = asOptStr(input['profile']);
  const rawAdapter = asOptStr(input['adapter']);
  const rawPurpose = asOptStr(input['purpose']);
  const inferredSlot =
    !rawProfile && !rawAdapter
      ? rawPurpose === 'review' || rawPurpose === 'research'
        ? 'gpt-expert'
        : rawPurpose === 'implement'
          ? 'worker'
          : 'agy-expert'
      : undefined;

  const rawWsObj = resolveEffectiveWorkspaceOption(input);
  const reuseWsId = extractReuseWorkspaceId(input);
  const existingReuseWs = reuseWsId ? store.queryWorkspace(reuseWsId) : null;
  const explicitSelectors = validateWorkspaceSelectors(input);
  const hasExplicitSelector = Boolean(explicitSelectors.explicitPath || explicitSelectors.explicitProjectId);
  let cwd: string;
  let explicitProjectId: string | undefined;
  if (hasExplicitSelector) {
    const resolved = await resolveWorkspacePath(input, sessionRoot);
    cwd = resolved.cwd;
    explicitProjectId = resolved.explicitProjectId;
  } else if (existingReuseWs) {
    const wsCwd =
      typeof existingReuseWs.lifecycle['worktreeCwd'] === 'string' &&
      existingReuseWs.lifecycle['worktreeCwd'].length > 0
        ? existingReuseWs.lifecycle['worktreeCwd']
        : existingReuseWs.checkoutRoot;
    cwd = realpathSafe(wsCwd);
  } else {
    const resolved = await resolveWorkspacePath(input, sessionRoot);
    cwd = resolved.cwd;
    explicitProjectId = resolved.explicitProjectId;
  }
  if (!fs.existsSync(cwd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
      reason: 'workspace_not_found',
    });
  }

  const loadedWorkers = await workersLoader.loadHot();
  const requestedSlot = rawProfile ?? inferredSlot;
  const probeCache = new Map<string, DriverProbeResult | undefined>();
  const imagePaths = asOptStrArr(input['imagePaths']);
  const rawWsMode = rawWsObj?.['mode'];
  const workspaceMode: WorkspaceDispatchMode =
    rawWsMode === 'worktree' || rawWsMode === 'reuse' || rawWsMode === 'direct'
      ? rawWsMode
      : input['isolation'] === 'worktree'
        ? 'worktree'
        : 'direct';
  const needsWorktreeCap =
    workspaceMode === 'worktree' ||
    (workspaceMode === 'reuse' && existingReuseWs?.kind === 'worktree');
  const hasImages = Boolean(imagePaths && imagePaths.length > 0);
  const requiredCaps: DriverCapabilitiesRequirement = {
    ...(hasImages ? { supportsImages: true } : {}),
    ...(needsWorktreeCap ? { supportsWorktree: true } : {}),
  };

  let resolvedSlot: WorkerSlotSpec | undefined;
  let executionSnapshot: WorkerExecutionSnapshot | undefined;
  if (requestedSlot && isWorkerSlotSelector(requestedSlot)) {
    const resolved = await resolveWorkerAndBuildSnapshot({
      loaded: loadedWorkers,
      workerId: requestedSlot,
      drivers,
      probeCache,
      overrides: {
        ...(asOptStr(input['model']) ? { model: asOptStr(input['model']) } : {}),
        ...(asOptStr(input['thoughtLevel']) ? { thoughtLevel: asOptStr(input['thoughtLevel']) } : {}),
        ...(asOptStr(input['mode']) ? { mode: asOptStr(input['mode']) } : {}),
      },
      requiredCapabilities: requiredCaps,
    });
    resolvedSlot = resolved.slot;
    executionSnapshot = resolved.executionSnapshot;
  } else if (
    requestedSlot &&
    !(CANONICAL_DRIVER_IDS as readonly string[]).includes(requestedSlot)
  ) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `未知的 profile 槽位：${requestedSlot}`, {
      reason: 'unknown_worker_slot',
      details: { requestedSlotId: requestedSlot },
    });
  }

  const adapter =
    resolvedSlot?.adapter ??
    rawAdapter ??
    (requestedSlot && (CANONICAL_DRIVER_IDS as readonly string[]).includes(requestedSlot)
      ? requestedSlot
      : 'agy-acp');
  const profile = resolvedSlot?.id ?? requestedSlot ?? adapter;
  if (!resolvedSlot) {
    await assertDirectAdapterCapabilitiesAndThrow({
      config: loadedWorkers.config,
      drivers,
      adapter,
      excludeWorkerId: '',
      requiredCapabilities: requiredCaps,
      probeCache,
    });
  }

  const purpose =
    inferDispatchDefaultPurpose({
      explicitPurpose: rawPurpose,
      slotId: profile,
      hasResolvedSlot: Boolean(resolvedSlot),
      explicitAdapter: adapter,
    }) ?? 'consult';
  const access: RunAccess = purpose === 'implement' ? 'write' : 'read';
  const rawEphemeral = asOptBool(input['ephemeral']);
  const threadId = asOptStr(input['threadId']);
  validateExternalCodexEphemeralInput({
    adapter,
    template: 'single',
    keep,
    ephemeral: rawEphemeral,
    threadId,
  });

  const workerId = `wrk-${crypto.randomUUID()}`;
  const runId = `run-${crypto.randomUUID()}`;
  const title = asOptStr(input['title']) ?? brief.slice(0, 80);
  const scope = asOptStrArr(input['scope']) ?? (Array.isArray(rawWsObj?.scope) ? rawWsObj.scope : undefined);
  const entryPaths = asOptStrArr(input['entryPaths']);
  const rawSources = input['sources'] as readonly RawCaseSourceInput[] | undefined;
  const normalizedSources = rawSources ? normalizeValidatedSources(rawSources) : undefined;
  const model = asOptStr(input['model']) ?? (resolvedSlot?.model ?? undefined);
  const thoughtLevel = asOptStr(input['thoughtLevel']) ?? (resolvedSlot?.effort ?? undefined);
  const mode = asOptStr(input['mode']) ?? (resolvedSlot?.mode ?? undefined);
  const memoryScope =
    input['memoryScope'] === null
      ? null
      : (asOptStr(input['memoryScope']) ?? resolvedSlot?.memoryScope ?? undefined);
  const actorObj = (actor ?? {}) as Record<string, unknown>;
  const actorSubject = asOptStr(input['actorSubject']) ?? asOptStr(actorObj['subject']);
  const conversationId =
    assertOptionalConversationId(input['conversationId'], 'conversationId') ??
    extractActorConversationId(actor) ??
    undefined;

  const codexDefaultEphemeral =
    !keep &&
    shouldPersistCodexDefaultEphemeral({
      template: 'single',
      ephemeral: rawEphemeral,
      threadId,
    });

  const explicitMemoryKey = asOptStr(input['memoryKey']);
  const resolveMemKey = (checkoutKey: string, projectId: string): string | undefined => {
    if (adapter !== 'hermes-acp') return explicitMemoryKey;
    return (
      computeHermesReservationMemoryKey({
        runId,
        caseId: workerId,
        memberId: 'm1',
        adapter,
        workerId: profile,
        checkoutKey,
        projectId,
        cwd,
        independentBlind: false,
        explicitMemoryKey,
        runMemoryScope: memoryScope,
        presetMemoryScope: resolvedSlot?.memoryScope ?? null,
      }).memoryKey ?? undefined
    );
  };

  if (workspaceMode === 'reuse') {
    if (!existingReuseWs) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到待重挂的工作区：${String(reuseWsId)}`, {
        reason: 'workspace_not_found',
      });
    }
    const callerProbe = hasExplicitSelector ? await probeWorkspaceFn(cwd) : undefined;
    const reuseCoords = resolveReuseStartWorkspaceCoords({
      store,
      workspace: existingReuseWs,
      hasCallerPath: hasExplicitSelector,
      hasExplicitPath: Boolean(explicitSelectors.explicitPath),
      callerCwd: cwd,
      callerProbe,
      explicitProjectId,
    });
    assertNotDraining();
    const resolvedSources =
      normalizedSources && normalizedSources.length > 0
        ? store.freezeCaseSources({
            sources: normalizedSources,
            targetCheckoutRoot:
              existingReuseWs.kind === 'worktree'
                ? (reuseCoords.expectedCheckoutRoot ?? reuseCoords.projectRoot)
                : existingReuseWs.checkoutRoot,
            ...(existingReuseWs.kind === 'worktree'
              ? {}
              : { targetCheckoutKey: existingReuseWs.checkoutKey }),
            runsDir,
          })
        : undefined;
    const res = store.createWorkerDispatch({
      requestId,
      instanceId: engine.instanceId,
      projectId: reuseCoords.projectId,
      projectRoot: reuseCoords.projectRoot,
      frozenCwd: foldFrozenCwdKey(reuseCoords.cwd),
      workspace: {
        cwd: reuseCoords.cwd,
        checkoutRoot: existingReuseWs.checkoutRoot,
        checkoutKey: existingReuseWs.checkoutKey,
        repoKey: existingReuseWs.repoKey,
        cwdRel: reuseCoords.cwdRel,
        gitState: 'git',
      },
      workspaceMode: 'reuse',
      workspaceKind: (existingReuseWs.kind === 'worktree' ? 'worktree' : 'direct') as WorkspaceKind,
      baseCommit: existingReuseWs.baseCommit,
      title,
      brief,
      profile,
      adapter,
      purpose,
      access,
      keep,
      workerId,
      runId,
      memoryKey: resolveMemKey(existingReuseWs.checkoutKey, reuseCoords.projectId),
      ...(explicitMemoryKey ? { explicitMemoryKey } : {}),
      memoryScope,
      model,
      thoughtLevel,
      mode,
      ephemeral: rawEphemeral,
      codexDefaultEphemeral,
      threadId,
      entryPaths,
      imagePaths,
      scope,
      sources: normalizedSources,
      resolvedSources,
      executionSnapshot: executionSnapshot as unknown as Readonly<Record<string, unknown>> | undefined,
      actorSubject,
      conversationId,
    });
    if (!res.replayed) engine.launchStoredRun(res.runId);
    return res;
  }

  const workspace = await probeWorkspaceFn(cwd);
  assertNotDraining();
  const projectId = resolveProjectIdForRepo({
    store,
    repoKey: workspace.repoKey,
    projectRoot: workspace.checkoutRoot,
    explicitProjectId,
  });
  const resolvedSources =
    normalizedSources && normalizedSources.length > 0
      ? store.freezeCaseSources({
          sources: normalizedSources,
          targetCheckoutRoot: workspace.checkoutRoot,
          targetCheckoutKey: workspace.checkoutKey,
          runsDir,
        })
      : undefined;

  if (workspaceMode === 'worktree') {
    if (access !== 'write') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        "仅写任务（purpose='implement'）允许新建独立工作树，只读任务请使用 direct 或 reuse。",
        { reason: 'worktree_requires_write_access' },
      );
    }
    if (!worktreeManager) {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, 'Sidecar 未配置 WorktreeManager，无法创建工作树。', {
        reason: 'worktree_manager_unavailable',
      });
    }
    const createdWt = await worktreeManager.createWorktree({ repoCwd: cwd, scope });
    const cleanup = async () => {
      await worktreeManager
        .removeWorktree({ repoCwd: cwd, worktreePath: createdWt.worktreePath, force: true })
        .catch(() => {});
    };
    try {
      assertNotDraining();
      const wtAttach: WorktreeAttachment = { ...createdWt, sourceCheckoutRoot: workspace.checkoutRoot };
      const res = store.createWorkerDispatch({
        requestId,
        instanceId: engine.instanceId,
        projectId,
        projectRoot: workspace.checkoutRoot,
        frozenCwd: foldFrozenCwdKey(cwd),
        workspace: {
          cwd: createdWt.worktreeCwd,
          checkoutRoot: createdWt.checkoutRoot,
          checkoutKey: createdWt.checkoutKey,
          repoKey: createdWt.repoKey,
          cwdRel: createdWt.cwdRel,
          gitState: 'git',
        },
        workspaceMode: 'worktree',
        workspaceKind: 'worktree',
        baseCommit: createdWt.baseline.commitRef,
        workspaceLifecycleExtra: {
          worktreePath: createdWt.worktreePath,
          worktreeCwd: createdWt.worktreeCwd,
          cwdRel: createdWt.cwdRel,
          sourceCheckoutRoot: workspace.checkoutRoot,
          ...(scope ? { scope: [...scope] } : {}),
        },
        title,
        brief,
        profile,
        adapter,
        purpose,
        access,
        keep,
        workerId,
        runId,
        memoryKey: resolveMemKey(createdWt.checkoutKey, projectId),
        ...(explicitMemoryKey ? { explicitMemoryKey } : {}),
        memoryScope,
        model,
        thoughtLevel,
        mode,
        ephemeral: rawEphemeral,
        codexDefaultEphemeral,
        threadId,
        entryPaths,
        imagePaths,
        scope,
        sources: normalizedSources,
        resolvedSources,
        executionSnapshot: executionSnapshot as unknown as Readonly<Record<string, unknown>> | undefined,
        actorSubject,
        conversationId,
      });
      if (res.replayed) await cleanup();
      else engine.launchStoredRun(res.runId, wtAttach);
      return res;
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  const res = store.createWorkerDispatch({
    requestId,
    instanceId: engine.instanceId,
    projectId,
    projectRoot: workspace.checkoutRoot,
    frozenCwd: foldFrozenCwdKey(cwd),
    workspace,
    workspaceMode: 'direct',
    workspaceKind: 'direct',
    workspaceLifecycleExtra: { cwdRel: workspace.cwdRel, worktreeCwd: workspace.cwd },
    title,
    brief,
    profile,
    adapter,
    purpose,
    access,
    keep,
    workerId,
    runId,
    memoryKey: resolveMemKey(workspace.checkoutKey, projectId),
    ...(explicitMemoryKey ? { explicitMemoryKey } : {}),
    memoryScope,
    model,
    thoughtLevel,
    mode,
    ephemeral: rawEphemeral,
    codexDefaultEphemeral,
    threadId,
    entryPaths,
    imagePaths,
    scope,
    sources: normalizedSources,
    resolvedSources,
    executionSnapshot: executionSnapshot as unknown as Readonly<Record<string, unknown>> | undefined,
    actorSubject,
    conversationId,
  });
  if (!res.replayed) engine.launchStoredRun(res.runId);
  return res;
}
