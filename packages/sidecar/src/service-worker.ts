// packages/sidecar/src/service-worker.ts — Sidecar V6 Worker 编排（create / continue / retire / release）

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  assertOptionalConversationId,
  extractActorConversationId,
  extractReuseWorkspaceId,
  inferDispatchDefaultPurpose,
  isV6WorkerCaseConfig,
  normalizeValidatedSources,
  readRawWorkspaceOption,
  resolveEffectiveWorkspaceOption,
  resolveValidatedWorkspaceMode,
  resolveWorkerSlot,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
  type DriverCapabilitiesRequirement,
  type DriverProbeResult,
  type DriverRegistryPort,
  type RawCaseSourceInput,
  type RunAccess,
  type WorkerExecutionSnapshot,
  type WorkerMemoryScope,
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
import {
  asOptBool,
  asOptDriverMode,
  asOptNum,
  asOptStr,
  asOptStrArr,
  assertAdapterMatchesSlot,
  assertNoDeprecatedDispatchFields,
  assertValidWorkerModeField,
  extractSlotCallerOverrides,
  extractWorkerExecutionPayloadFields,
  isCanonicalDriverId,
  parseStoredCanonicalIntent,
  validateStrictDispatchFields,
} from './service-v6-helpers.ts';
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

function isSlotSelectorName(value: string): boolean {
  return isWorkerSlotSelector(value);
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
  assertNoDeprecatedDispatchFields(input, action);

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
      reason: asOptStr(input['reason']),
      note: asOptStr(input['note']),
    });
  }

  if (action !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `不支持的 dispatch action=${action}（仅允许省略或 retire / release）。`,
      { reason: 'unsupported_dispatch_action', details: { action } },
    );
  }

  const rawWorkerId = asOptStr(input['workerId']);
  if (rawWorkerId !== undefined) {
    if (isSlotSelectorName(rawWorkerId) || isCanonicalDriverId(rawWorkerId)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `字段 workerId 仅用于指定运行期 Worker 实例（wrk-<uuid>），禁止传入配置槽位或驱动名 "${rawWorkerId}"（请改用 profile 或 adapter）。`,
        { reason: 'worker_id_must_be_instance', details: { workerId: rawWorkerId } },
      );
    }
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
  assertValidWorkerModeField(input['mode']);
  const strictFields = validateStrictDispatchFields(input);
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

  const {
    sourceSelection,
    resumeSessionId,
    sessionId,
    keepSessionDir,
    inputPayload: continueInputPayload,
  } = extractWorkerExecutionPayloadFields(input);
  const rawSources = input['sources'] as readonly RawCaseSourceInput[] | undefined;
  const normalizedSources = rawSources
    ? normalizeValidatedSources(rawSources, {
        sourceRunId: sourceSelection.sourceRunId,
        sourceMode: sourceSelection.sourceMode,
      })
    : undefined;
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
  const existingReq = store.queryRequest(requestId, 'internal_gather');
  const imagePaths = asOptStrArr(input['imagePaths']);
  if (!existingReq && imagePaths && imagePaths.length > 0) {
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
    mode: asOptDriverMode(input['mode']),
    threadId: asOptStr(input['threadId']),
    ...(asOptStr(input['sessionKey']) ? { sessionKey: asOptStr(input['sessionKey']) } : {}),
    ...(continueMemoryKey !== undefined ? { memoryKey: continueMemoryKey } : {}),
    explicitMemoryKey: explicitMemoryKey ?? null,
    ...(inputMemoryScope !== undefined ? { memoryScope: inputMemoryScope } : {}),
    entryPaths: asOptStrArr(input['entryPaths']),
    imagePaths,
    scope: asOptStrArr(input['scope']),
    ...(normalizedSources ? { sources: normalizedSources } : {}),
    ...(resolvedSources ? { resolvedSources } : {}),
    ...(sourceSelection.sourceRunId ? { sourceRunId: sourceSelection.sourceRunId } : {}),
    ...(sourceSelection.sourceMode ? { sourceMode: sourceSelection.sourceMode } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(keepSessionDir !== undefined ? { keepSessionDir } : {}),
    ...(Object.keys(continueInputPayload).length > 0 ? { inputPayload: continueInputPayload } : {}),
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
  assertValidWorkerModeField(input['mode']);
  const strictFields = validateStrictDispatchFields(input);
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
          : undefined
      : undefined;

  const { workspaceMode } = resolveValidatedWorkspaceMode({
    isolation: input['isolation'],
    workspace: readRawWorkspaceOption(input),
  });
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

  const existingReq = store.queryRequest(requestId, 'internal_gather');
  const loadedWorkers = existingReq ? undefined : await workersLoader.loadHot();
  const requestedSlot = rawProfile ?? inferredSlot;
  const probeCache = new Map<string, DriverProbeResult | undefined>();
  const imagePaths = strictFields.imagePaths;
  const needsWorktreeCap =
    workspaceMode === 'worktree' ||
    (workspaceMode === 'reuse' && existingReuseWs?.kind === 'worktree');
  const {
    sourceSelection,
    resumeSessionId,
    sessionId,
    keepSessionDir,
    inputPayload: workerInputPayload,
  } = extractWorkerExecutionPayloadFields(input);
  const sessionKey = asOptStr(input['sessionKey']);
  const hermesHome = asOptStr(input['hermesHome']);
  const hasImages = Boolean(imagePaths && imagePaths.length > 0);
  const needsResumeCap = Boolean(resumeSessionId || sessionId);
  const requiredCaps: DriverCapabilitiesRequirement = {
    ...(hasImages ? { supportsImages: true } : {}),
    ...(needsWorktreeCap ? { supportsWorktree: true } : {}),
    ...(needsResumeCap ? { resumeSession: true } : {}),
  };

  let resolvedSlot: WorkerSlotSpec | undefined;
  let executionSnapshot: WorkerExecutionSnapshot | undefined;
  const storedReplayIntent = parseStoredCanonicalIntent(existingReq);
  const reuseStoredSlotOnReplay =
    Boolean(existingReq) &&
    Boolean(requestedSlot) &&
    isWorkerSlotSelector(requestedSlot!) &&
    storedReplayIntent?.['profile'] === requestedSlot;

  const inputMode = asOptDriverMode(input['mode']);
  if (!existingReq && requestedSlot && isWorkerSlotSelector(requestedSlot)) {
    const previewSlot = resolveWorkerSlot(loadedWorkers!.config, requestedSlot);
    assertAdapterMatchesSlot({
      profile: previewSlot.id,
      adapter: rawAdapter,
      slotAdapter: previewSlot.adapter,
    });
    const rawInputMemoryScope =
      input['memoryScope'] === null
        ? null
        : (asOptStr(input['memoryScope']) as WorkerMemoryScope | undefined);
    const resolved = await resolveWorkerAndBuildSnapshot({
      loaded: loadedWorkers!,
      workerId: requestedSlot,
      drivers,
      probeCache,
      overrides: {
        ...(asOptStr(input['model']) ? { model: asOptStr(input['model']) } : {}),
        ...(asOptStr(input['thoughtLevel']) ? { thoughtLevel: asOptStr(input['thoughtLevel']) } : {}),
        ...(inputMode !== undefined ? { mode: inputMode } : {}),
        ...(rawInputMemoryScope !== undefined ? { memoryScope: rawInputMemoryScope } : {}),
      },
      requiredCapabilities: requiredCaps,
    });
    resolvedSlot = resolved.slot;
    executionSnapshot = resolved.executionSnapshot;
  } else if (!existingReq && requestedSlot && !isCanonicalDriverId(requestedSlot)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `未知的 profile 槽位：${requestedSlot}`, {
      reason: 'unknown_worker_slot',
      details: { requestedSlotId: requestedSlot },
    });
  }

  // 规范驱动 ID 为不可变常量，即使在同 requestId 重放时显式传入矛盾 adapter 亦立报 adapter_slot_mismatch
  if (rawAdapter && requestedSlot && isCanonicalDriverId(requestedSlot)) {
    assertAdapterMatchesSlot({
      profile: requestedSlot,
      adapter: rawAdapter,
      slotAdapter: requestedSlot,
    });
  }

  const adapter =
    resolvedSlot?.adapter ??
    rawAdapter ??
    (reuseStoredSlotOnReplay ? asOptStr(storedReplayIntent?.['adapter']) : undefined) ??
    (requestedSlot && isCanonicalDriverId(requestedSlot) ? requestedSlot : 'agy-acp');
  const profile = resolvedSlot?.id ?? requestedSlot ?? adapter;
  // 既有 requestId 跳过驱动可用性探测，交由 Store 单事务幂等核验（同意图重放、异意图报 REQUEST_CONFLICT 而非提前报 UNSUPPORTED）
  if (!resolvedSlot && !existingReq) {
    await assertDirectAdapterCapabilitiesAndThrow({
      config: loadedWorkers!.config,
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
  if (workspaceMode === 'worktree' && access !== 'write') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      "仅显式 worktree 写成员（purpose='implement'）允许新建独立工作树，只读成员请使用 direct 或 reuse。",
      { reason: 'worktree_requires_write_access' },
    );
  }
  const rawEphemeral = strictFields.ephemeral;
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
  const scope = strictFields.scope;
  const entryPaths = strictFields.entryPaths;
  const rawSources = input['sources'] as readonly RawCaseSourceInput[] | undefined;
  const normalizedSources = rawSources
    ? normalizeValidatedSources(rawSources, {
        sourceRunId: sourceSelection?.sourceRunId,
        sourceMode: sourceSelection?.sourceMode,
      })
    : undefined;
  const model =
    asOptStr(input['model']) ??
    (resolvedSlot?.model ?? (reuseStoredSlotOnReplay ? asOptStr(storedReplayIntent?.['model']) : undefined));
  const thoughtLevel =
    asOptStr(input['thoughtLevel']) ??
    (resolvedSlot?.effort ??
      (reuseStoredSlotOnReplay ? asOptStr(storedReplayIntent?.['thoughtLevel']) : undefined));
  const storedReplayMode =
    reuseStoredSlotOnReplay &&
    storedReplayIntent &&
    Object.prototype.hasOwnProperty.call(storedReplayIntent, 'modeValue')
      ? storedReplayIntent['modeValue'] === null
        ? null
        : asOptStr(storedReplayIntent['modeValue'])
      : undefined;
  const mode =
    inputMode !== undefined
      ? inputMode
      : resolvedSlot
        ? resolvedSlot.mode
        : storedReplayMode;
  const memoryScope =
    input['memoryScope'] === null
      ? null
      : (asOptStr(input['memoryScope']) ??
        resolvedSlot?.memoryScope ??
        (reuseStoredSlotOnReplay && storedReplayIntent?.['memoryScope'] === null
          ? null
          : reuseStoredSlotOnReplay
            ? asOptStr(storedReplayIntent?.['memoryScope'])
            : undefined));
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

  const commonCreateFields = {
    requestId,
    instanceId: engine.instanceId,
    title,
    brief,
    profile,
    adapter,
    purpose,
    access,
    keep,
    workerId,
    runId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(explicitMemoryKey ? { explicitMemoryKey } : {}),
    memoryScope,
    ...(hermesHome ? { hermesHome } : {}),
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
    ...(sourceSelection.sourceRunId ? { sourceRunId: sourceSelection.sourceRunId } : {}),
    ...(sourceSelection.sourceMode ? { sourceMode: sourceSelection.sourceMode } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(keepSessionDir !== undefined ? { keepSessionDir } : {}),
    ...(Object.keys(workerInputPayload).length > 0 ? { inputPayload: workerInputPayload } : {}),
    callerOverrides: extractSlotCallerOverrides(input),
    executionSnapshot: (executionSnapshot ??
      (inputMode !== undefined ? { mode: inputMode } : undefined)) as unknown as
      | Readonly<Record<string, unknown>>
      | undefined,
    actorSubject,
    conversationId,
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
    const hasPersistedSourceRoot =
      typeof existingReuseWs.lifecycle['sourceCheckoutRoot'] === 'string' &&
      existingReuseWs.lifecycle['sourceCheckoutRoot'].trim().length > 0;
    const recoveredWorktreeSourceRoot =
      existingReuseWs.kind === 'worktree' && !hasPersistedSourceRoot
        ? (reuseCoords.expectedCheckoutRoot ??
            (foldFrozenCwdKey(reuseCoords.sourceRoot) !==
            foldFrozenCwdKey(existingReuseWs.checkoutRoot)
              ? reuseCoords.sourceRoot
              : undefined))
        : undefined;
    const res = store.createWorkerDispatch({
      ...commonCreateFields,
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
      ...(recoveredWorktreeSourceRoot
        ? { workspaceLifecycleExtra: { sourceCheckoutRoot: recoveredWorktreeSourceRoot } }
        : {}),
      memoryKey: resolveMemKey(existingReuseWs.checkoutKey, reuseCoords.projectId),
      resolvedSources,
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
        ...commonCreateFields,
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
        memoryKey: resolveMemKey(createdWt.checkoutKey, projectId),
        resolvedSources,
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
    ...commonCreateFields,
    projectId,
    projectRoot: workspace.checkoutRoot,
    frozenCwd: foldFrozenCwdKey(cwd),
    workspace,
    workspaceMode: 'direct',
    workspaceKind: 'direct',
    workspaceLifecycleExtra: { cwdRel: workspace.cwdRel, worktreeCwd: workspace.cwd },
    memoryKey: resolveMemKey(workspace.checkoutKey, projectId),
    resolvedSources,
  });
  if (!res.replayed) engine.launchStoredRun(res.runId);
  return res;
}
