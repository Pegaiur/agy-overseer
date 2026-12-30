// packages/sidecar/src/service-case-v6.ts — Sidecar V6 协作房间编排（case open / step 与能力/sources[] 预检）

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  assertOptionalConversationId,
  extractActorConversationId,
  extractReuseWorkspaceId,
  isV6RoomPolicy,
  mapV6PolicyToTemplate,
  normalizeValidatedSourceSelection,
  normalizeValidatedSources,
  readRawWorkspaceOption,
  resolveEffectiveWorkspaceOption,
  resolveValidatedWorkspaceMode,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
  type DriverProbeResult,
  type DriverRegistryPort,
  type PeerMode,
  type RawCaseSourceInput,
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
import { assertMultiMemberImagePolicy } from './image-delivery-policy.ts';
import {
  asOptBool,
  asOptNum,
  asOptStr,
  asOptStrArr,
  assertSourceRunEligibleForRoom,
  buildPreviewPlanForV6ImagePolicy,
  buildReplayV6MemberInput,
  parseStoredCanonicalIntent,
  resolveV6MemberInput,
  type ResolvedV6MemberResult,
} from './service-v6-helpers.ts';
import { computeHermesReservationMemoryKey } from './session-wiring.ts';
import { WorkersConfigLoader } from './workers.ts';
import {
  resolveReuseIdempotencyCwd,
  resolveReuseStartWorkspaceCoords,
} from './workspace-coords.ts';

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
  readonly validatedWorkspaceMode?: WorkspaceDispatchMode;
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

  if (Object.prototype.hasOwnProperty.call(input, 'mode') && input['mode'] !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'case(open) 禁止在顶层传入 mode，请在对应成员项中设置 members[].mode。',
      { reason: 'top_level_mode_forbidden_with_members', details: { field: 'mode' } },
    );
  }
  if (!Array.isArray(input['members']) || input['members'].length < 1 || input['members'].length > 8) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case(open) 必须提供 1–8 个成员。', {
      reason: 'invalid_member_count',
    });
  }
  const rawMembers = input['members'] as readonly Record<string, unknown>[];
  for (let idx = 0; idx < rawMembers.length; idx += 1) {
    const rm = rawMembers[idx];
    if (rm && typeof rm === 'object' && Object.prototype.hasOwnProperty.call(rm, 'mode') && rm['mode'] !== undefined) {
      if (typeof rm['mode'] !== 'string' || rm['mode'].trim().length === 0) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `members[${idx}].mode 必须为非空字符串。`,
          { reason: 'invalid_member_mode', details: { field: `members[${idx}].mode` } },
        );
      }
    }
  }
  const cwd = resolvedWorkspace.cwd;
  if (!fs.existsSync(cwd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
      reason: 'workspace_not_found',
    });
  }

  const workspaceMode =
    params.validatedWorkspaceMode ??
    resolveValidatedWorkspaceMode({
      isolation: input['isolation'],
      workspace: readRawWorkspaceOption(input),
    }).workspaceMode;
  const effectiveWs = resolveEffectiveWorkspaceOption(input);
  const reuseWsId = extractReuseWorkspaceId(input);
  const reuseWs = reuseWsId ? store.queryWorkspace(reuseWsId) : null;
  const needsWorktreeCap =
    workspaceMode === 'worktree' || (workspaceMode === 'reuse' && reuseWs?.kind === 'worktree');

  // 先查已落库幂等记录：重放跳过实时 workers.json 准入、能力探测、来源预检与建树，交由 Store 单事务权威裁决
  const existingReq = store.queryRequest(requestId, 'internal_gather');
  const storedIntentObj = parseStoredCanonicalIntent(existingReq);
  const storedMembers = Array.isArray(storedIntentObj?.['members'])
    ? (storedIntentObj['members'] as Record<string, unknown>[])
    : undefined;

  const members: V6RoomMemberInput[] = [];
  const resolvedMemberResults: ResolvedV6MemberResult[] = [];
  const imagePaths = asOptStrArr(input['imagePaths']);
  const sourceSelection = normalizeValidatedSourceSelection(
    asOptStr(input['sourceRunId']),
    asOptStr(input['sourceMode']),
  );

  if (existingReq) {
    for (let i = 0; i < rawMembers.length; i += 1) {
      const raw = rawMembers[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `members[${i}] 必须为对象。`, {
          reason: 'invalid_member',
        });
      }
      members.push(buildReplayV6MemberInput({ raw, index: i, storedMembers }));
    }
  } else {
    const loadedWorkers = await workersLoader.loadHot();
    const probeCache = new Map<string, DriverProbeResult | undefined>();
    for (let i = 0; i < rawMembers.length; i += 1) {
      const raw = rawMembers[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `members[${i}] 必须为对象。`, {
          reason: 'invalid_member',
        });
      }
      const resolved = await resolveV6MemberInput({
        raw,
        index: i,
        loadedWorkers,
        drivers,
        store,
        probeCache,
        needsWorktreeCap,
      });
      resolvedMemberResults.push(resolved);
      members.push(resolved.memberInput);
    }

    // 校验顶层 ephemeral / threadId 与生效成员驱动集合约束
    validateExternalCodexEphemeralInput({
      template,
      memberAdapters: resolvedMemberResults.map((r) => r.effectiveAdapter),
      ephemeral: asOptBool(input['ephemeral']),
      threadId: asOptStr(input['threadId']),
    });

    // 带图建房：建树、占写锁与入库前核验主流程参与席（不含待命 advisor）图片能力，全员不支持 Fail-Closed 拒收
    if (imagePaths && imagePaths.length > 0) {
      const previewPlan = buildPreviewPlanForV6ImagePolicy({
        policy,
        blind,
        brief: typeof input['brief'] === 'string' ? input['brief'] : '',
        title: asOptStr(input['title']),
        resolvedMembers: resolvedMemberResults,
      });
      await assertMultiMemberImagePolicy({
        plan: previewPlan,
        config: loadedWorkers.config,
        drivers,
        probeCache,
      });
    }

    // 单来源 sourceRunId 建房前提前核验资格（拒收不存在或未公开盲审来源，零占锁零建房）
    if (sourceSelection.sourceRunId) {
      assertSourceRunEligibleForRoom(store, sourceSelection.sourceRunId);
    }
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
  const normalizedSources = rawSources
    ? normalizeValidatedSources(rawSources, {
        sourceRunId: sourceSelection.sourceRunId,
        sourceMode: sourceSelection.sourceMode,
      })
    : undefined;
  const scope = asOptStrArr(input['scope']) ?? (Array.isArray(effectiveWs?.scope) ? effectiveWs.scope : undefined);
  const entryPaths = asOptStrArr(input['entryPaths']);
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
    ...(sourceSelection.sourceRunId ? { sourceRunId: sourceSelection.sourceRunId } : {}),
    ...(sourceSelection.sourceMode ? { sourceMode: sourceSelection.sourceMode } : {}),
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
      !existingReq && normalizedSources && normalizedSources.length > 0
        ? store.freezeCaseSources({
            sources: normalizedSources,
            targetCheckoutRoot:
              reuseWs.kind === 'worktree' ? reuseCoords.sourceRoot : reuseWs.checkoutRoot,
            ...(reuseWs.kind === 'worktree' ? {} : { targetCheckoutKey: reuseWs.checkoutKey }),
            runsDir,
          })
        : undefined;
    const hasPersistedSourceRoot =
      typeof reuseWs.lifecycle['sourceCheckoutRoot'] === 'string' &&
      reuseWs.lifecycle['sourceCheckoutRoot'].trim().length > 0;
    const recoveredWorktreeSourceRoot =
      reuseWs.kind === 'worktree' && !hasPersistedSourceRoot
        ? (reuseCoords.expectedCheckoutRoot ??
            (foldFrozenCwdKey(reuseCoords.sourceRoot) !==
            foldFrozenCwdKey(reuseWs.checkoutRoot)
              ? reuseCoords.sourceRoot
              : undefined))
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
      ...(recoveredWorktreeSourceRoot
        ? { workspaceLifecycleExtra: { sourceCheckoutRoot: recoveredWorktreeSourceRoot } }
        : {}),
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
    !existingReq && normalizedSources && normalizedSources.length > 0
      ? store.freezeCaseSources({
          sources: normalizedSources,
          targetCheckoutRoot: probed.checkoutRoot,
          targetCheckoutKey: probed.checkoutKey,
          runsDir,
        })
      : undefined;

  if (workspaceMode === 'worktree') {
    if (existingReq) {
      return store.openV6Room({
        ...commonOpenFields,
        projectId,
        projectRoot: probed.checkoutRoot,
        workspace: probed,
        workspaceMode: 'worktree',
        workspaceKind: 'worktree',
        memoryKeysByMember: {},
      });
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

  const existingReq = store.queryRequest(requestId, 'internal_gather');
  const storedIntentObj = parseStoredCanonicalIntent(existingReq);
  const storedAddMembers = Array.isArray(storedIntentObj?.['addMembers'])
    ? (storedIntentObj['addMembers'] as Record<string, unknown>[])
    : undefined;

  let addMembers: V6RoomMemberInput[] | undefined;
  if (input['addMembers'] !== undefined) {
    if (!Array.isArray(input['addMembers'])) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'addMembers 必须为数组。', {
        reason: 'invalid_add_members',
      });
    }
    addMembers = [];
    if (existingReq) {
      for (let i = 0; i < input['addMembers'].length; i += 1) {
        const raw = input['addMembers'][i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `addMembers[${i}] 必须为对象。`, {
            reason: 'invalid_add_members',
          });
        }
        addMembers.push(
          buildReplayV6MemberInput({
            raw: raw as Record<string, unknown>,
            index: i,
            storedMembers: storedAddMembers,
          }),
        );
      }
    } else {
      const loadedWorkers = await workersLoader.loadHot();
      const probeCache = new Map<string, DriverProbeResult | undefined>();
      for (let i = 0; i < input['addMembers'].length; i += 1) {
        const raw = input['addMembers'][i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `addMembers[${i}] 必须为对象。`, {
            reason: 'invalid_add_members',
          });
        }
        const resolved = await resolveV6MemberInput({
          raw: raw as Record<string, unknown>,
          index: i,
          loadedWorkers,
          drivers,
          store,
          probeCache,
          needsWorktreeCap: false,
        });
        addMembers.push(resolved.memberInput);
      }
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
