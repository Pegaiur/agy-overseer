// packages/sidecar/src/service-case-v6.ts — Sidecar V6 协作房间编排（case open / step 与能力/sources[] 预检）

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  assertOptionalConversationId,
  extractActorConversationId,
  extractReuseWorkspaceId,
  isV6RoomPolicy,
  mapV6PolicyToTemplate,
  normalizeValidatedSources,
  resolveEffectiveWorkspaceOption,
  shouldPersistCodexDefaultEphemeral,
  type CanAskSpec,
  type DriverCapabilitiesRequirement,
  type DriverProbeResult,
  type DriverRegistryPort,
  type MemberRole,
  type PeerMode,
  type RawCaseSourceInput,
  type RunAccess,
  type SalonEndMode,
  type StepNextAction,
  type V6RoomPolicy,
  type WorkspaceDispatchMode,
  type WorkspaceKind,
  type WorkspaceProbeResult,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import { foldFrozenCwdKey } from '@ovsr/platform';
import type {
  OpenV6RoomResult,
  StepV6RoomResult,
  StoreHandle,
  V6RoomMemberInput,
} from '@ovsr/store';
import type { CaseEngine } from './case-engine.ts';
import { buildReserveInputForV6StepPlan } from './case-step-reserve.ts';
import { resolveProjectIdForRepo, type WorktreeManager } from './dispatch-context.ts';
import { computeHermesReservationMemoryKey } from './session-wiring.ts';
import {
  WorkersConfigLoader,
  assertDirectAdapterCapabilitiesAndThrow,
  isWorkerSlotSelector,
  resolveWorkerAndBuildSnapshot,
} from './workers.ts';
import {
  resolveReuseIdempotencyCwd,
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

/** 解析单个 V6 房间成员（兼容借入持久 Worker 与内联配置槽位），执行驱动能力预检与快照冻结。 */
async function resolveV6MemberInput(params: {
  readonly raw: Record<string, unknown>;
  readonly index: number;
  readonly loadedWorkers: Awaited<ReturnType<WorkersConfigLoader['loadHot']>>;
  readonly drivers: DriverRegistryPort;
  readonly store: StoreHandle;
  readonly probeCache: Map<string, DriverProbeResult | undefined>;
  readonly needsWorktreeCap: boolean;
}): Promise<V6RoomMemberInput> {
  const { raw, index, loadedWorkers, drivers, store, probeCache, needsWorktreeCap } = params;
  const id = asOptStr(raw['id']);
  const diagId = id ?? `m${index + 1}`;
  const rawBorrowId = asOptStr(raw['borrowWorkerId']);
  const rawWorkerId = asOptStr(raw['workerId']);
  const rawProfile = asOptStr(raw['profile']);
  const rawAdapter = asOptStr(raw['adapter']);
  const role = asOptStr(raw['role']) as MemberRole | undefined;
  const access = asOptStr(raw['access']) as RunAccess | undefined;
  const purpose = asOptStr(raw['purpose']);
  const rawCanAsk = raw['canAsk'] as CanAskSpec | undefined;

  const isBorrowCandidate =
    rawBorrowId !== undefined ||
    (rawWorkerId !== undefined &&
      !isSlotSelectorName(rawWorkerId) &&
      !(CANONICAL_DRIVER_IDS as readonly string[]).includes(rawWorkerId) &&
      (rawWorkerId.startsWith('wrk-') || store.queryCaseStatus(rawWorkerId) !== null));

  if (isBorrowCandidate) {
    const borrowWorkerId = rawBorrowId ?? rawWorkerId!;
    const workerDetail = store.queryCaseDetail(borrowWorkerId, { viewer: 'internal_gather', limit: 1 });
    if (workerDetail) {
      const sole = workerDetail.members[0] ?? {};
      const adapter = typeof sole['adapter'] === 'string' ? sole['adapter'] : undefined;
      if (adapter) {
        await assertDirectAdapterCapabilitiesAndThrow({
          config: loadedWorkers.config,
          drivers,
          adapter,
          excludeWorkerId: '',
          memberId: diagId,
          requiredCapabilities: {},
          probeCache,
        });
      }
    }
    return {
      ...(id ? { id } : {}),
      ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
      ...(role ? { role } : {}),
      ...(access ? { access } : {}),
      ...(purpose ? { purpose } : {}),
      borrowWorkerId,
      ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
      ...(asOptStr(raw['model']) ? { model: asOptStr(raw['model']) } : {}),
      ...(asOptStr(raw['thoughtLevel']) ? { thoughtLevel: asOptStr(raw['thoughtLevel']) } : {}),
      ...(asOptStr(raw['mode']) ? { mode: asOptStr(raw['mode']) } : {}),
    };
  }

  const slotSelector = rawProfile ?? rawWorkerId;
  const reqCaps: DriverCapabilitiesRequirement = {
    ...(needsWorktreeCap && (access === 'write' || role === 'author') ? { supportsWorktree: true } : {}),
  };

  if (slotSelector && isWorkerSlotSelector(slotSelector)) {
    const resolved = await resolveWorkerAndBuildSnapshot({
      loaded: loadedWorkers,
      workerId: slotSelector,
      memberId: diagId,
      drivers,
      probeCache,
      overrides: {
        ...(asOptStr(raw['model']) ? { model: asOptStr(raw['model']) } : {}),
        ...(asOptStr(raw['thoughtLevel']) ? { thoughtLevel: asOptStr(raw['thoughtLevel']) } : {}),
        ...(asOptStr(raw['mode']) ? { mode: asOptStr(raw['mode']) } : {}),
        ...(raw['inlinePeer'] === false ? { inlinePeer: false } : {}),
      },
      requiredCapabilities: reqCaps,
    });
    const effectiveInlinePeer = resolved.slot.inlinePeer && raw['inlinePeer'] !== false;
    return {
      ...(id ? { id } : {}),
      ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
      ...(role ? { role } : {}),
      ...(access ? { access } : {}),
      ...(purpose ? { purpose } : {}),
      profile: resolved.slot.id,
      adapter: resolved.slot.adapter,
      inlinePeer: effectiveInlinePeer,
      ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
      ...(asOptStr(raw['model']) ?? resolved.slot.model
        ? { model: (asOptStr(raw['model']) ?? resolved.slot.model) as string }
        : {}),
      ...(asOptStr(raw['thoughtLevel']) ?? resolved.slot.effort
        ? { thoughtLevel: (asOptStr(raw['thoughtLevel']) ?? resolved.slot.effort) as string }
        : {}),
      ...(asOptStr(raw['mode']) ?? resolved.slot.mode
        ? { mode: (asOptStr(raw['mode']) ?? resolved.slot.mode) as string }
        : {}),
      ...(typeof raw['ephemeral'] === 'boolean' ? { ephemeral: raw['ephemeral'] } : {}),
      ...(asOptStr(raw['threadId']) ? { threadId: asOptStr(raw['threadId']) } : {}),
      ...(asOptStr(raw['sessionKey']) ? { sessionKey: asOptStr(raw['sessionKey']) } : {}),
      ...(asOptStr(raw['memoryKey']) ? { memoryKey: asOptStr(raw['memoryKey']) } : {}),
      ...(raw['memoryScope'] === null || typeof raw['memoryScope'] === 'string'
        ? { memoryScope: raw['memoryScope'] as string | null }
        : resolved.slot.memoryScope !== null
          ? { memoryScope: resolved.slot.memoryScope }
          : {}),
      ...(asOptStr(raw['hermesHome']) ? { hermesHome: asOptStr(raw['hermesHome']) } : {}),
      executionSnapshot: {
        ...(resolved.executionSnapshot as unknown as Record<string, unknown>),
        inlinePeer: effectiveInlinePeer,
      },
    };
  }

  const adapter =
    rawAdapter ??
    (slotSelector && (CANONICAL_DRIVER_IDS as readonly string[]).includes(slotSelector)
      ? slotSelector
      : '');
  if (!adapter) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `成员 ${diagId} 必须提供有效的 profile / adapter / workerId。`, {
      reason: 'member_profile_required',
      details: { memberId: diagId },
    });
  }
  await assertDirectAdapterCapabilitiesAndThrow({
    config: loadedWorkers.config,
    drivers,
    adapter,
    excludeWorkerId: '',
    memberId: diagId,
    requiredCapabilities: reqCaps,
    probeCache,
  });

  return {
    ...(id ? { id } : {}),
    ...(asOptStr(raw['alias']) ? { alias: asOptStr(raw['alias']) } : {}),
    ...(role ? { role } : {}),
    ...(access ? { access } : {}),
    ...(purpose ? { purpose } : {}),
    profile: slotSelector ?? adapter,
    adapter,
    ...(typeof raw['inlinePeer'] === 'boolean' ? { inlinePeer: raw['inlinePeer'] } : {}),
    ...(rawCanAsk !== undefined ? { canAsk: rawCanAsk } : {}),
    ...(asOptStr(raw['model']) ? { model: asOptStr(raw['model']) } : {}),
    ...(asOptStr(raw['thoughtLevel']) ? { thoughtLevel: asOptStr(raw['thoughtLevel']) } : {}),
    ...(asOptStr(raw['mode']) ? { mode: asOptStr(raw['mode']) } : {}),
    ...(typeof raw['ephemeral'] === 'boolean' ? { ephemeral: raw['ephemeral'] } : {}),
    ...(asOptStr(raw['threadId']) ? { threadId: asOptStr(raw['threadId']) } : {}),
    ...(asOptStr(raw['sessionKey']) ? { sessionKey: asOptStr(raw['sessionKey']) } : {}),
    ...(asOptStr(raw['memoryKey']) ? { memoryKey: asOptStr(raw['memoryKey']) } : {}),
    ...(raw['memoryScope'] === null || typeof raw['memoryScope'] === 'string'
      ? { memoryScope: raw['memoryScope'] as string | null }
      : {}),
    ...(asOptStr(raw['hermesHome']) ? { hermesHome: asOptStr(raw['hermesHome']) } : {}),
  };
}

/** 处理 V6 case(action:'open')：热读配置、预检能力与 sources[]、准备工作区并单事务建房拉起首轮 Run。 */
export async function handleV6CaseOpen(params: {
  readonly input: Record<string, unknown>;
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly resolvedWorkspace: {
    readonly cwd: string;
    readonly explicitProjectId?: string;
    readonly hasCallerPath: boolean;
    readonly hasExplicitPath?: boolean;
  };
  readonly store: StoreHandle;
  readonly engine: CaseEngine;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader: WorkersConfigLoader;
  readonly worktreeManager?: WorktreeManager;
  readonly runsDir?: string;
  readonly probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly assertNotDraining: () => void;
}): Promise<OpenV6RoomResult> {
  const {
    input,
    actor,
    resolvedWorkspace,
    store,
    engine,
    drivers,
    workersLoader,
    worktreeManager,
    runsDir,
    probeWorkspaceFn,
    assertNotDraining,
  } = params;

  const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
  const rawPolicy = input['policy'];
  let policy: V6RoomPolicy | null = null;
  if (rawPolicy !== undefined && rawPolicy !== null) {
    if (!isV6RoomPolicy(rawPolicy)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `无效的 case(open) policy：${String(rawPolicy)}（仅允许 round_robin / verify_loop 或省略）。`,
        { reason: 'invalid_policy' },
      );
    }
    policy = rawPolicy;
  }
  const template = mapV6PolicyToTemplate(policy);
  const blind =
    policy === 'verify_loop'
      ? true
      : policy === 'round_robin'
        ? input['blind'] !== false
        : input['blind'] === true;

  if (!Array.isArray(input['members']) || input['members'].length < 1 || input['members'].length > 8) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case(open) 必须提供 1–8 个成员。', {
      reason: 'invalid_member_count',
    });
  }
  const rawMembers = input['members'] as readonly Record<string, unknown>[];
  const cwd = resolvedWorkspace.cwd;
  if (!fs.existsSync(cwd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
      reason: 'workspace_not_found',
    });
  }

  const effectiveWs = resolveEffectiveWorkspaceOption(input);
  const reuseWsId = extractReuseWorkspaceId(input);
  const reuseWs = reuseWsId ? store.queryWorkspace(reuseWsId) : null;
  const rawWsMode = effectiveWs?.['mode'];
  const workspaceMode: WorkspaceDispatchMode =
    rawWsMode === 'worktree' || rawWsMode === 'reuse' || rawWsMode === 'direct'
      ? rawWsMode
      : input['isolation'] === 'worktree'
        ? 'worktree'
        : 'direct';
  const needsWorktreeCap =
    workspaceMode === 'worktree' || (workspaceMode === 'reuse' && reuseWs?.kind === 'worktree');

  const loadedWorkers = await workersLoader.loadHot();
  const probeCache = new Map<string, DriverProbeResult | undefined>();
  const members: V6RoomMemberInput[] = [];
  for (let i = 0; i < rawMembers.length; i += 1) {
    const raw = rawMembers[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `members[${i}] 必须为对象。`, {
        reason: 'invalid_member',
      });
    }
    members.push(
      await resolveV6MemberInput({
        raw,
        index: i,
        loadedWorkers,
        drivers,
        store,
        probeCache,
        needsWorktreeCap,
      }),
    );
  }

  const caseId = `case-${crypto.randomUUID()}`;
  const runIdsByMember: Record<string, string> = {};
  for (let i = 0; i < members.length; i += 1) {
    const id = members[i]!.id ?? `m${i + 1}`;
    runIdsByMember[id] = `run-${crypto.randomUUID()}`;
  }

  const codexDefaultEphemeral = shouldPersistCodexDefaultEphemeral({
    template,
    independentReview: policy === 'verify_loop' ? true : policy === null ? blind : false,
    ephemeral: asOptBool(input['ephemeral']),
    threadId: asOptStr(input['threadId']),
  });

  const isInitialBlind = policy === 'verify_loop' ? false : blind;
  const buildHermesMemKeys = (checkoutKey: string, projectId: string): Record<string, string | null> => {
    const out: Record<string, string | null> = {};
    for (let i = 0; i < members.length; i += 1) {
      const m = members[i]!;
      const id = m.id ?? `m${i + 1}`;
      if (m.adapter !== 'hermes-acp') continue;
      const hm = computeHermesReservationMemoryKey({
        runId: runIdsByMember[id]!,
        adapter: m.adapter,
        caseId,
        memberId: id,
        workerId: m.profile ?? m.adapter,
        checkoutKey,
        projectId,
        cwd,
        independentBlind: isInitialBlind,
        explicitMemoryKey: isInitialBlind ? null : m.memoryKey,
        memberMemoryScope: m.memoryScope,
      });
      out[id] = hm.memoryKey;
    }
    return out;
  };

  const idempotencyCwd = resolveReuseIdempotencyCwd({
    store,
    reuseWorkspaceId: reuseWsId,
    callerCwd: cwd,
    hasExplicitPath: resolvedWorkspace.hasExplicitPath ?? resolvedWorkspace.hasCallerPath,
  });
  const foldedCwd = foldFrozenCwdKey(idempotencyCwd);
  const rawSources = input['sources'] as readonly RawCaseSourceInput[] | undefined;
  const normalizedSources = rawSources ? normalizeValidatedSources(rawSources) : undefined;
  const scope = asOptStrArr(input['scope']) ?? (Array.isArray(effectiveWs?.scope) ? effectiveWs.scope : undefined);
  const entryPaths = asOptStrArr(input['entryPaths']);
  const imagePaths = asOptStrArr(input['imagePaths']);
  const actorObj = (actor ?? {}) as Record<string, unknown>;
  const actorSubject = asOptStr(input['actorSubject']) ?? asOptStr(actorObj['subject']);
  const conversationId =
    assertOptionalConversationId(input['conversationId'], 'conversationId') ??
    extractActorConversationId(actor) ??
    undefined;

  const commonOpenFields = {
    requestId,
    instanceId: engine.instanceId,
    caseId,
    frozenCwd: foldedCwd,
    title: asOptStr(input['title']),
    brief: typeof input['brief'] === 'string' ? input['brief'] : '',
    policy,
    blind,
    end: asOptStr(input['end']) as SalonEndMode | undefined,
    maxRounds: input['maxRounds'] === null ? null : asOptNum(input['maxRounds']),
    maxReworks: asOptNum(input['maxReworks']),
    maxRuns: asOptNum(input['maxRuns']),
    peerMode: asOptStr(input['peerMode']) as PeerMode | undefined,
    members,
    runIdsByMember,
    codexDefaultEphemeral,
    ephemeral: asOptBool(input['ephemeral']),
    threadId: asOptStr(input['threadId']),
    entryPaths,
    imagePaths,
    scope,
    sources: normalizedSources,
    actorSubject,
    conversationId,
  };

  if (workspaceMode === 'reuse') {
    if (!reuseWs) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到待重挂的工作区：${String(reuseWsId)}`, {
        reason: 'workspace_not_found',
      });
    }
    const callerProbe = resolvedWorkspace.hasCallerPath ? await probeWorkspaceFn(cwd) : undefined;
    const reuseCoords = resolveReuseStartWorkspaceCoords({
      store,
      workspace: reuseWs,
      hasCallerPath: resolvedWorkspace.hasCallerPath,
      hasExplicitPath: resolvedWorkspace.hasExplicitPath ?? resolvedWorkspace.hasCallerPath,
      callerCwd: cwd,
      callerProbe,
      explicitProjectId: resolvedWorkspace.explicitProjectId,
    });
    assertNotDraining();
    const resolvedSources =
      normalizedSources && normalizedSources.length > 0
        ? store.freezeCaseSources({
            sources: normalizedSources,
            targetCheckoutRoot:
              reuseWs.kind === 'worktree' ? reuseCoords.sourceRoot : reuseWs.checkoutRoot,
            ...(reuseWs.kind === 'worktree' ? {} : { targetCheckoutKey: reuseWs.checkoutKey }),
            runsDir,
          })
        : undefined;
    const opened = store.openV6Room({
      ...commonOpenFields,
      projectId: reuseCoords.projectId,
      projectRoot: reuseCoords.sourceRoot,
      workspace: {
        cwd: reuseCoords.cwd,
        checkoutRoot: reuseWs.checkoutRoot,
        checkoutKey: reuseWs.checkoutKey,
        repoKey: reuseWs.repoKey,
        cwdRel: reuseCoords.cwdRel,
        gitState: 'git',
      },
      workspaceMode: 'reuse',
      workspaceKind: (reuseWs.kind === 'worktree' ? 'worktree' : 'direct') as WorkspaceKind,
      baseCommit: reuseWs.baseCommit,
      memoryKeysByMember: buildHermesMemKeys(reuseWs.checkoutKey, reuseCoords.projectId),
      ...(resolvedSources ? { resolvedSources } : {}),
    });
    if (!opened.replayed) {
      for (const runId of opened.runIds) engine.launchStoredRun(runId);
    }
    return opened;
  }

  const probed = await probeWorkspaceFn(cwd);
  assertNotDraining();
  const projectId = resolveProjectIdForRepo({
    store,
    repoKey: probed.repoKey,
    projectRoot: probed.checkoutRoot,
    explicitProjectId: resolvedWorkspace.explicitProjectId,
  });
  const resolvedSources =
    normalizedSources && normalizedSources.length > 0
      ? store.freezeCaseSources({
          sources: normalizedSources,
          targetCheckoutRoot: probed.checkoutRoot,
          targetCheckoutKey: probed.checkoutKey,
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
      const wtAttach: WorktreeAttachment = { ...createdWt, sourceCheckoutRoot: probed.checkoutRoot };
      const opened = store.openV6Room({
        ...commonOpenFields,
        projectId,
        projectRoot: probed.checkoutRoot,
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
          sourceCheckoutRoot: probed.checkoutRoot,
          ...(scope ? { scope: [...scope] } : {}),
        },
        memoryKeysByMember: buildHermesMemKeys(createdWt.checkoutKey, projectId),
        ...(resolvedSources ? { resolvedSources } : {}),
      });
      if (opened.replayed) await cleanup();
      else {
        for (const runId of opened.runIds) engine.launchStoredRun(runId, wtAttach);
      }
      return opened;
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  const opened = store.openV6Room({
    ...commonOpenFields,
    projectId,
    projectRoot: probed.checkoutRoot,
    workspace: probed,
    workspaceMode: 'direct',
    workspaceKind: 'direct',
    workspaceLifecycleExtra: { cwdRel: probed.cwdRel, worktreeCwd: probed.cwd },
    memoryKeysByMember: buildHermesMemKeys(probed.checkoutKey, projectId),
    ...(resolvedSources ? { resolvedSources } : {}),
  });
  if (!opened.replayed) {
    for (const runId of opened.runIds) engine.launchStoredRun(runId);
  }
  return opened;
}

const STEP_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'action',
  'requestId',
  'caseId',
  'expectedRevision',
  'addMembers',
  'removeMembers',
  'extraRuns',
  'publish',
  'blind',
  'next',
  'message',
  'targetMembers',
  'reason',
]);

/** 处理 V6 case(action:'step')：调席解析 + 单事务四步管线 + 拉起新 Run 或发射 publish 段信号。 */
export async function handleV6CaseStep(params: {
  readonly input: Record<string, unknown>;
  readonly store: StoreHandle;
  readonly engine: CaseEngine;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader: WorkersConfigLoader;
  readonly assertNotDraining: () => void;
}): Promise<StepV6RoomResult> {
  const { input, store, engine, drivers, workersLoader, assertNotDraining } = params;
  assertNotDraining();

  for (const key of Object.keys(input)) {
    if (input[key] !== undefined && !STEP_ALLOWED_KEYS.has(key)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `case step 不接受字段 "${key}"。`, {
        reason: 'invalid_step_field',
      });
    }
  }
  const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
  const caseId = asOptStr(input['caseId']);
  if (!caseId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case step 必须指定 caseId。', {
      reason: 'missing_case_id',
    });
  }
  const expectedRevision = asOptNum(input['expectedRevision']);
  if (expectedRevision === undefined || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case step 必须提供 expectedRevision >= 1。', {
      reason: 'invalid_expected_revision',
    });
  }

  let addMembers: V6RoomMemberInput[] | undefined;
  if (input['addMembers'] !== undefined) {
    if (!Array.isArray(input['addMembers'])) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'addMembers 必须为数组。', {
        reason: 'invalid_add_members',
      });
    }
    const loadedWorkers = await workersLoader.loadHot();
    const probeCache = new Map<string, DriverProbeResult | undefined>();
    addMembers = [];
    for (let i = 0; i < input['addMembers'].length; i += 1) {
      const raw = input['addMembers'][i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `addMembers[${i}] 必须为对象。`, {
          reason: 'invalid_add_members',
        });
      }
      addMembers.push(
        await resolveV6MemberInput({
          raw: raw as Record<string, unknown>,
          index: i,
          loadedWorkers,
          drivers,
          store,
          probeCache,
          needsWorktreeCap: false,
        }),
      );
    }
  }

  const removeMembers = asOptStrArr(input['removeMembers']);
  const stepped = store.stepV6Room({
    requestId,
    caseId,
    expectedRevision,
    instanceId: engine.instanceId,
    ...(addMembers ? { addMembers } : {}),
    ...(removeMembers ? { removeMembers } : {}),
    extraRuns: asOptNum(input['extraRuns']),
    publish: asOptBool(input['publish']),
    blind: asOptBool(input['blind']),
    next: asOptStr(input['next']) as StepNextAction | undefined,
    message: typeof input['message'] === 'string' ? input['message'] : undefined,
    targetMembers: asOptStrArr(input['targetMembers']),
    reason: asOptStr(input['reason']),
    buildReserveInput: (ctx) =>
      buildReserveInputForV6StepPlan({
        store,
        instanceId: engine.instanceId,
        worktreesDir: engine.worktreesDir,
        ...ctx,
      }),
  });

  if (!stepped.replayed) {
    if (stepped.executed) {
      for (const runId of stepped.runIds ?? []) {
        engine.launchStoredRun(runId);
      }
    } else if (stepped.plan.kind === 'mutate_only' && stepped.plan.publish) {
      engine.emitSegmentSignalAsync(stepped.waitId, stepped.caseId, 'standby');
    }
  }
  return stepped;
}
