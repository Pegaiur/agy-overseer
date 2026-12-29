// packages/sidecar/src/service-case-multi.ts — 多模板 case(start/resume/close/release) 与 10 视图 query 路由

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  MAX_CASE_RUNS,
  assertOptionalConversationId,
  compileCasePlan,
  compileInitialTurnSpec,
  compileRunTurnSpec,
  extractActorConversationId,
  extractReuseWorkspaceId,
  isLegacyCompatibleCanonicalIntent,
  isResumeHistoryScope,
  isResumeMessageScope,
  resolveEffectiveWorkspaceOption,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
  type CaseTemplate,
  type DriverCapabilitiesRequirement,
  type DriverRegistryPort,
  type RawCaseMemberInput,
  type RawCasePlanInput,
  type ResumeHistoryScope,
  type ResumeMessageScope,
  type ResumeNextAction,
  type WorkerExecutionSnapshot,
  type WorkspaceKind,
  type WorkspaceProbeResult,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import { foldFrozenCwdKey } from '@ovsr/platform';
import type { StartMultiCaseResult, StoreHandle } from '@ovsr/store';
import type { CaseEngine } from './case-engine.ts';
import {
  resolveProjectIdForRepo,
  type WorktreeManager,
} from './dispatch-context.ts';
import { assertMultiMemberImagePolicy } from './image-delivery-policy.ts';
import { handleFullQueryView } from './service-query.ts';
import {
  resolveReuseIdempotencyCwd,
  resolveReuseStartWorkspaceCoords,
} from './workspace-coords.ts';
import { computeHermesReservationMemoryKey } from './session-wiring.ts';
import {
  WorkersConfigLoader,
  assertDirectAdapterCapabilitiesAndThrow,
  isWorkerSlotSelector,
  resolveWorkerAndBuildSnapshot,
} from './workers.ts';

export { handleFullQueryView } from './service-query.ts';

function asOptStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptNum(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function asOptBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asOptStrArr(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/** 处理 consult / review_loop / salon 多成员模板 start（支持 direct / worktree / reuse）。 */
export async function handleMultiTemplateCaseStart(params: {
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
  readonly workersLoader?: WorkersConfigLoader;
  readonly worktreeManager?: WorktreeManager;
  readonly runsDir?: string;
  readonly probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly assertNotDraining: () => void;
}): Promise<StartMultiCaseResult> {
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
  const template = (asOptStr(input['template']) ?? 'single') as CaseTemplate;
  const actorObj = (actor ?? {}) as Record<string, unknown>;
  const rawMembers = Array.isArray(input['members'])
    ? (input['members'] as readonly RawCaseMemberInput[])
    : [];
  const cwd = resolvedWorkspace.cwd;
  const reuseWsIdEarly = extractReuseWorkspaceId(input);
  const idempotencyCwd = resolveReuseIdempotencyCwd({
    store,
    reuseWorkspaceId: reuseWsIdEarly,
    callerCwd: cwd,
    hasExplicitPath: resolvedWorkspace.hasExplicitPath ?? resolvedWorkspace.hasCallerPath,
  });
  const foldedCwd = foldFrozenCwdKey(idempotencyCwd);

  const buildPlanInput = (
    members: readonly RawCaseMemberInput[],
    codexDefaultEphemeralVal: boolean | undefined,
  ): RawCasePlanInput => ({
    template,
    brief: typeof input['brief'] === 'string' ? input['brief'] : '',
    title: asOptStr(input['title']),
    purpose: asOptStr(input['purpose']),
    members,
    config:
      input['config'] && typeof input['config'] === 'object' && !Array.isArray(input['config'])
        ? (input['config'] as Record<string, unknown>)
        : undefined,
    protocolVersion: input['protocolVersion'] === null ? null : asOptNum(input['protocolVersion']),
    retention: asOptStr(input['retention']) as RawCasePlanInput['retention'],
    maxRuns: asOptNum(input['maxRuns']),
    maxReworks: asOptNum(input['maxReworks']),
    startMode: asOptStr(input['startMode']) as RawCasePlanInput['startMode'],
    independentReview: asOptBool(input['independentReview']),
    peerMode: asOptStr(input['peerMode']) as RawCasePlanInput['peerMode'],
    salonEnd: asOptStr(input['salonEnd']) as RawCasePlanInput['salonEnd'],
    maxRounds: input['maxRounds'] === null ? null : asOptNum(input['maxRounds']),
    workspace:
      input['workspace'] && typeof input['workspace'] === 'object' && !Array.isArray(input['workspace'])
        ? (input['workspace'] as RawCasePlanInput['workspace'])
        : undefined,
    isolation: asOptStr(input['isolation']) as 'direct' | 'worktree' | undefined,
    scope: asOptStrArr(input['scope']),
    entryPaths: asOptStrArr(input['entryPaths']),
    imagePaths: input['imagePaths'] as readonly string[] | undefined,
    sourceRunId: asOptStr(input['sourceRunId']),
    sourceMode: asOptStr(input['sourceMode']) as 'default' | 'changes' | undefined,
    sources: input['sources'] as RawCasePlanInput['sources'],
    ephemeral: asOptBool(input['ephemeral']),
    codexDefaultEphemeral: codexDefaultEphemeralVal,
    threadId: asOptStr(input['threadId']),
    actorSubject: asOptStr(input['actorSubject']) ?? asOptStr(actorObj['subject']),
    conversationId:
      assertOptionalConversationId(input['conversationId'], 'conversationId') ??
      extractActorConversationId(actor) ??
      undefined,
  });

  const rawConfigObj =
    input['config'] && typeof input['config'] === 'object' && !Array.isArray(input['config'])
      ? (input['config'] as Record<string, unknown>)
      : undefined;
  // 与 compileCasePlan#readConfigOrTop 对齐：config 优先于顶层字段
  const explicitCodexDefEph =
    asOptBool(rawConfigObj?.['codexDefaultEphemeral']) ?? asOptBool(input['codexDefaultEphemeral']);
  const effectiveIndependentReview =
    template === 'review_loop'
      ? true
      : (asOptBool(rawConfigObj?.['independentReview']) ?? asOptBool(input['independentReview']) ?? false);
  const effectiveRetention =
    (asOptStr(rawConfigObj?.['retention']) ?? asOptStr(input['retention'])) as
      | RawCasePlanInput['retention']
      | undefined;
  const computedCodexDefEph =
    explicitCodexDefEph !== undefined
      ? explicitCodexDefEph
      : shouldPersistCodexDefaultEphemeral({
          template,
          retention: effectiveRetention,
          independentReview: effectiveIndependentReview,
          ephemeral: asOptBool(input['ephemeral']),
          threadId: asOptStr(input['threadId']),
        });

  // 先于最新 workers.json 校验、探测与建树检查既有 requestId 控制帖
  const existingReq = store.queryRequest(requestId, 'internal_gather');
  if (existingReq) {
    const storedIntent =
      typeof existingReq.payload['canonicalIntent'] === 'string'
        ? existingReq.payload['canonicalIntent']
        : '';
    const rawStoredCwd =
      typeof existingReq.payload['frozenCwd'] === 'string' ? existingReq.payload['frozenCwd'] : '';
    const storedCwd = rawStoredCwd ? foldFrozenCwdKey(rawStoredCwd) : '';
    const origIntentObj =
      existingReq.payload['intent'] && typeof existingReq.payload['intent'] === 'object'
        ? (existingReq.payload['intent'] as Record<string, unknown>)
        : undefined;
    const origMembers = Array.isArray(origIntentObj?.['members'])
      ? (origIntentObj!['members'] as Array<Record<string, unknown>>)
      : undefined;
    const replayMembers: RawCaseMemberInput[] = rawMembers.map((m, idx) => {
      // 显式传了 m.id 时仅按 ID 精确匹配、绝不覆写 m.id 或回退位置匹配；仅当 !m.id 时按位置补齐默认 ID
      const orig = m.id
        ? origMembers?.find((om) => om['id'] === m.id)
        : origMembers?.[idx];
      const origAdapter = typeof orig?.['adapter'] === 'string' ? orig['adapter'] : undefined;
      const origId = !m.id && typeof orig?.['id'] === 'string' ? orig['id'] : m.id;
      const hasRecordedExplicitAdapter =
        orig !== undefined && Object.prototype.hasOwnProperty.call(orig, 'explicitAdapter');
      const recordedExplicitAdapter = hasRecordedExplicitAdapter
        ? (typeof orig!['explicitAdapter'] === 'string' ? orig!['explicitAdapter'] : undefined)
        : undefined;
      const canRestoreAdapter =
        Boolean(origAdapter) &&
        (hasRecordedExplicitAdapter
          ? m.adapter === recordedExplicitAdapter
          : !m.adapter);
      return {
        ...m,
        ...(origId ? { id: origId } : {}),
        ...(canRestoreAdapter ? { adapter: origAdapter } : {}),
      };
    });
    const replayCompiled = compileCasePlan(
      buildPlanInput(replayMembers, computedCodexDefEph),
      { defaultProtocolVersion: 1, allowLegacyMaxRuns: true },
    );
    if (
      existingReq.action === 'start' &&
      storedCwd === foldedCwd &&
      isLegacyCompatibleCanonicalIntent(storedIntent, replayCompiled.canonicalIntent)
    ) {
      const r = existingReq.receipt;
      const replayRetention =
        r['retention'] === 'standby' || existingReq.payload['retention'] === 'standby'
          ? ('standby' as const)
          : undefined;
      return {
        accepted: true,
        requestId,
        caseId: String(r['caseId'] ?? existingReq.caseId),
        template: (r['template'] as CaseTemplate) ?? replayCompiled.template,
        revision: Number(r['revision'] ?? 1),
        segment: Number(r['segment'] ?? 1),
        waitId: String(r['waitId'] ?? `${existingReq.caseId}.s1`),
        ...(replayRetention ? { retention: replayRetention } : {}),
        ...(typeof r['runId'] === 'string' ? { runId: r['runId'] } : {}),
        runIds: Array.isArray(r['runIds']) ? (r['runIds'] as string[]) : [],
        solicitPostId: typeof r['solicitPostId'] === 'number' ? r['solicitPostId'] : null,
        replayed: true,
      };
    }
    throw new ContractError(ERROR_CODES.REQUEST_CONFLICT, `request_id=${requestId} 已存在但意图不一致。`, {
      reason: 'idempotency_mismatch',
    });
  }

  // 非重放新建请求在触发热读/探测/建树前即刻强制守住 maxRuns 1..64 上限
  const rawNewMaxRuns =
    rawConfigObj &&
    Object.prototype.hasOwnProperty.call(rawConfigObj, 'maxRuns') &&
    rawConfigObj['maxRuns'] !== undefined
      ? rawConfigObj['maxRuns']
      : input['maxRuns'];
  if (
    rawNewMaxRuns !== undefined &&
    (typeof rawNewMaxRuns !== 'number' ||
      !Number.isInteger(rawNewMaxRuns) ||
      rawNewMaxRuns < 1 ||
      rawNewMaxRuns > MAX_CASE_RUNS)
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `maxRuns 必须为 1–${MAX_CASE_RUNS} 之间的整数。`,
      { reason: 'invalid_max_runs' },
    );
  }

  // 单次 start 按需热读并固定同一 workers.json 快照，解析全部成员槽位并冻结执行快照
  const loader = workersLoader ?? new WorkersConfigLoader();
  const loadedWorkers = await loader.loadHot();
  const executionSnapshotsByMember: Record<string, Readonly<Record<string, unknown>>> = {};
  const effectiveWsEarly = resolveEffectiveWorkspaceOption(input);
  const reuseWsEarly = reuseWsIdEarly ? store.queryWorkspace(reuseWsIdEarly) : null;
  const effectiveImgsEarly =
    rawConfigObj && Object.prototype.hasOwnProperty.call(rawConfigObj, 'imagePaths') && rawConfigObj['imagePaths'] !== undefined
      ? asOptStrArr(rawConfigObj['imagePaths'])
      : asOptStrArr(input['imagePaths']);
  const hasImgsEarly = Boolean(effectiveImgsEarly?.length);
  const requireImagesPerMember = template === 'single' && hasImgsEarly;
  const effectiveIsoEarly = asOptStr(rawConfigObj?.['isolation']) ?? asOptStr(input['isolation']);
  const needsWtEarly =
    effectiveWsEarly?.mode === 'worktree' ||
    effectiveIsoEarly === 'worktree' ||
    (effectiveWsEarly?.mode === 'reuse' && reuseWsEarly?.kind === 'worktree');

  const probeCache = new Map<
    string,
    Awaited<ReturnType<NonNullable<DriverRegistryPort['probe']>>> | undefined
  >();
  const resolvedMembers: RawCaseMemberInput[] = [];
  const intentMembers: RawCaseMemberInput[] = [];
  const explicitAdapterByMember: Record<string, string | null> = {};
  for (let i = 0; i < rawMembers.length; i += 1) {
    const m = rawMembers[i]!;
    // 诊断用 ID 仅用于报错文案与槽位映射；保留原始 m.id 交由 compileCasePlan 校验，确保首次与同号重放语义严格一致
    const diagMemberId = typeof m.id === 'string' && m.id.trim().length > 0 ? m.id.trim() : `m${i + 1}`;
    const mapMemberKey = m.id === undefined || m.id === null ? `m${i + 1}` : m.id;
    explicitAdapterByMember[mapMemberKey] = m.adapter ?? null;
    const slotSelector = m.workerId ?? m.profile;
    if (slotSelector && isWorkerSlotSelector(slotSelector)) {
      const resolved = await resolveWorkerAndBuildSnapshot({
        loaded: loadedWorkers,
        workerId: slotSelector,
        memberId: diagMemberId,
        drivers,
        probeCache,
        overrides: {
          ...(m.model ? { model: m.model } : {}),
          ...(m.thoughtLevel ? { thoughtLevel: m.thoughtLevel } : {}),
          ...(m.mode ? { mode: m.mode } : {}),
          ...(m.memoryScope !== undefined ? { memoryScope: m.memoryScope as WorkerExecutionSnapshot['memoryScope'] } : {}),
          // inlinePeer 取预设开启与成员未禁用的交集：成员仅允许进一步关闭，严禁覆盖预设关闭的 inlinePeer:false
          ...(m.inlinePeer === false ? { inlinePeer: false } : {}),
        },
        requiredCapabilities: {
          ...(requireImagesPerMember ? { supportsImages: true } : {}),
          ...(needsWtEarly ? { supportsWorktree: true } : {}),
          ...(m.resumeSessionId || m.sessionId ? { resumeSession: true } : {}),
        },
      });
      const effectiveInlinePeer = resolved.slot.inlinePeer && m.inlinePeer !== false;
      executionSnapshotsByMember[mapMemberKey] = {
        ...(resolved.executionSnapshot as unknown as Record<string, unknown>),
        inlinePeer: effectiveInlinePeer,
      };
      intentMembers.push({
        ...m,
        adapter: resolved.slot.adapter,
      });
      resolvedMembers.push({
        ...m,
        adapter: resolved.slot.adapter,
        ...(m.model === undefined && resolved.slot.model ? { model: resolved.slot.model } : {}),
        ...(m.thoughtLevel === undefined && resolved.slot.effort
          ? { thoughtLevel: resolved.slot.effort }
          : {}),
        ...(m.mode === undefined && resolved.slot.mode ? { mode: resolved.slot.mode } : {}),
        ...(m.memoryScope === undefined && resolved.slot.memoryScope !== null
          ? { memoryScope: resolved.slot.memoryScope }
          : {}),
        inlinePeer: effectiveInlinePeer,
      });
    } else {
      intentMembers.push(m);
      resolvedMembers.push(m);
    }
  }

  const planInput = buildPlanInput(resolvedMembers, computedCodexDefEph);
  const compiled = compileCasePlan(planInput, { defaultProtocolVersion: 1 });
  // 规范意图仅纳入调用方显式入参 + 生效 adapter，绝不混入可变槽位默认值，确保同号幂等重放稳定命中
  const canonicalIntentOnly = compileCasePlan(
    buildPlanInput(intentMembers, computedCodexDefEph),
    { defaultProtocolVersion: 1 },
  ).canonicalIntent;

  const singleMemberEph =
    compiled.template === 'single' && compiled.members[0]
      ? compiled.members[0].ephemeralTriState === 'ephemeral'
        ? true
        : compiled.members[0].ephemeralTriState === 'persistent'
          ? false
          : undefined
      : undefined;
  validateExternalCodexEphemeralInput({
    template: compiled.template,
    ...(compiled.template === 'single' && compiled.members[0]
      ? { adapter: compiled.members[0].adapter }
      : { memberAdapters: compiled.members.map((m) => m.adapter) }),
    ephemeral: planInput.ephemeral ?? singleMemberEph,
    threadId:
      planInput.threadId ??
      (compiled.template === 'single' ? compiled.members[0]?.threadId : undefined),
  });

  if (!fs.existsSync(cwd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
      reason: 'workspace_not_found',
    });
  }

  const reuseWs =
    compiled.workspaceMode === 'reuse' && compiled.workspaceId
      ? store.queryWorkspace(compiled.workspaceId)
      : null;

  // 校验所有未由槽位预检过的成员驱动已注册并执行 probe + 能力交集预检（多成员图片准入统一交由 assertMultiMemberImagePolicy）
  const hasImages = Boolean(compiled.imagePaths && compiled.imagePaths.length > 0);
  const needsWorktreeCap =
    compiled.workspaceMode === 'worktree' ||
    (compiled.workspaceMode === 'reuse' && reuseWs?.kind === 'worktree');
  for (const m of compiled.members) {
    if (executionSnapshotsByMember[m.id]) continue;
    const needsResumeCap = Boolean(m.resumeSessionId || m.sessionId);
    const requiredCapabilities: DriverCapabilitiesRequirement = {
      ...(compiled.template === 'single' && hasImages ? { supportsImages: true } : {}),
      ...(needsWorktreeCap ? { supportsWorktree: true } : {}),
      ...(needsResumeCap ? { resumeSession: true } : {}),
    };
    await assertDirectAdapterCapabilitiesAndThrow({
      config: loadedWorkers.config,
      drivers,
      adapter: m.adapter,
      excludeWorkerId: m.workerId,
      memberId: m.id,
      requiredCapabilities,
      probeCache,
    });
  }

  if (hasImages && compiled.template !== 'single') {
    await assertMultiMemberImagePolicy({
      plan: compiled,
      config: loadedWorkers.config,
      drivers,
      probeCache,
    });
  }

  // 统一消费单源首轮 CompiledTurnSpec 计算初始成员 Codex 临时策略与 Hermes 零磁盘 memoryKey
  const initialSpec = compileInitialTurnSpec(compiled, { retention: compiled.retention });
  const initialStage = initialSpec.stage;
  const initialBlind = initialSpec.blindIsolated;
  const caseId = `case-${crypto.randomUUID()}`;
  const runIdsByMember: Record<string, string> = {};
  for (const m of compiled.members) {
    runIdsByMember[m.id] = `run-${crypto.randomUUID()}`;
  }
  const effectiveEphemeralByMember: Record<string, boolean> = {};
  for (const m of compiled.members) {
    const memberSpec = compileRunTurnSpec({
      plan: compiled,
      member: m,
      memberId: m.id,
      access: initialSpec.access,
      retention: compiled.retention,
      turnContext: { stage: initialStage },
      solicitIndependentReview: initialStage === 'consult' ? initialBlind : undefined,
      caseEphemeral: planInput.ephemeral,
      caseThreadId: compiled.threadId ?? null,
      codexDefaultEphemeral: compiled.codexDefaultEphemeral,
      hasPriorPersistentHistory: false,
    });
    effectiveEphemeralByMember[m.id] =
      memberSpec.codexPolicy?.isCodex === true && memberSpec.sessionLifespan === 'ephemeral';
  }
  const buildMemoryKeysByMember = (checkoutKey: string, projectId: string): Record<string, string | null> => {
    const map: Record<string, string | null> = {};
    for (const m of compiled.members) {
      if (m.adapter !== 'hermes-acp') continue;
      const hm = computeHermesReservationMemoryKey({
        runId: runIdsByMember[m.id]!,
        adapter: m.adapter,
        caseId,
        memberId: m.id,
        workerId: m.workerId,
        checkoutKey,
        projectId,
        cwd,
        independentBlind: initialBlind,
        explicitMemoryKey: initialBlind ? null : m.memoryKey,
        memberMemoryScope: m.memoryScope,
        presetMemoryScope:
          typeof executionSnapshotsByMember[m.id]?.['memoryScope'] === 'string'
            ? (executionSnapshotsByMember[m.id]!['memoryScope'] as string)
            : null,
      });
      map[m.id] = hm.memoryKey;
    }
    return map;
  };

  const controlIntentMeta = {
    members: compiled.members.map((m) => ({
      id: m.id,
      adapter: m.adapter,
      explicitAdapter: explicitAdapterByMember[m.id] ?? null,
      workerId: m.workerId,
      ...(m.sessionKey ? { sessionKey: m.sessionKey } : {}),
    })),
  };

  // 若指定了 sourceRunId，启动前经 @ovsr/store 单源 Worker 来源资格判定拒绝未广播盲审来源（B1）
  if (compiled.sourceRunId) {
    const eligibility = store.checkRunEligibleForWorkerSource(compiled.sourceRunId);
    if (!eligibility.eligible) {
      if (eligibility.reason === 'source_run_not_found') {
        throw new ContractError(
          ERROR_CODES.NOT_FOUND,
          `找不到指定的 sourceRunId：${compiled.sourceRunId}`,
          { reason: 'source_run_not_found', details: { sourceRunId: compiled.sourceRunId } },
        );
      }
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `来源运行 ${compiled.sourceRunId} 归属未公开盲审征询，禁止作为 Worker 来源引用。`,
        { reason: 'blind_review_pending', details: { sourceRunId: compiled.sourceRunId } },
      );
    }
  }

  if (compiled.workspaceMode === 'reuse') {
    const ws = compiled.workspaceId ? store.queryWorkspace(compiled.workspaceId) : null;
    if (!ws) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到待重挂的工作区：${String(compiled.workspaceId)}`, {
        reason: 'workspace_not_found',
      });
    }
    const callerProbe = resolvedWorkspace.hasCallerPath ? await probeWorkspaceFn(cwd) : undefined;
    const reuseCoords = resolveReuseStartWorkspaceCoords({
      store,
      workspace: ws,
      hasCallerPath: resolvedWorkspace.hasCallerPath,
      hasExplicitPath: resolvedWorkspace.hasExplicitPath ?? resolvedWorkspace.hasCallerPath,
      callerCwd: cwd,
      callerProbe,
      explicitProjectId: resolvedWorkspace.explicitProjectId,
    });
    const { cwd: effectiveCwd, cwdRel: effectiveCwdRel, sourceRoot, projectId: wsProjectId } =
      reuseCoords;

    assertNotDraining();
    // 受理期确定性冻结 sources[]（零建树/零写锁前拦截缺档、未公开盲卷、越界与超限 TOO_LARGE）
    const reuseResolvedSources =
      compiled.sources && compiled.sources.length > 0
        ? store.freezeCaseSources({
            sources: compiled.sources,
            targetCheckoutRoot: ws.kind === 'worktree' ? sourceRoot : ws.checkoutRoot,
            ...(ws.kind === 'worktree' ? {} : { targetCheckoutKey: ws.checkoutKey }),
            runsDir,
          })
        : undefined;
    return engine.startMultiMemberCase({
      caseId,
      requestId,
      instanceId: engine.instanceId,
      projectId: wsProjectId,
      projectRoot: sourceRoot,
      frozenCwd: foldedCwd,
      workspace: {
        cwd: effectiveCwd,
        checkoutRoot: ws.checkoutRoot,
        checkoutKey: ws.checkoutKey,
        repoKey: ws.repoKey,
        cwdRel: effectiveCwdRel,
        gitState: 'git',
      },
      workspaceKind: (ws.kind === 'worktree' ? 'worktree' : 'direct') as WorkspaceKind,
      baseCommit: ws.baseCommit,
      planInput,
      compiledPlan: compiled,
      canonicalIntentOverride: canonicalIntentOnly,
      controlIntentMeta,
      runIdsByMember,
      executionSnapshotsByMember,
      memoryKeysByMember: buildMemoryKeysByMember(ws.checkoutKey, wsProjectId),
      effectiveEphemeralByMember,
      ...(reuseResolvedSources ? { resolvedSources: reuseResolvedSources } : {}),
      actorSubject: planInput.actorSubject,
      conversationId: planInput.conversationId,
    });
  }

  const probed = await probeWorkspaceFn(cwd);
  assertNotDraining();
  const projectId = resolveProjectIdForRepo({
    store,
    repoKey: probed.repoKey,
    projectRoot: probed.checkoutRoot,
    explicitProjectId: resolvedWorkspace.explicitProjectId,
  });

  // 建树与占写锁前完成 sources[] 确定性冻结与 64/128 KiB 预检，超限/越界/盲卷零副作用拒收
  const resolvedSources =
    compiled.sources && compiled.sources.length > 0
      ? store.freezeCaseSources({
          sources: compiled.sources,
          targetCheckoutRoot: probed.checkoutRoot,
          targetCheckoutKey: probed.checkoutKey,
          runsDir,
        })
      : undefined;

  if (compiled.workspaceMode === 'worktree') {
    if (!worktreeManager) {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, 'Sidecar 未配置 WorktreeManager，无法创建工作树。', {
        reason: 'worktree_manager_unavailable',
      });
    }
    const createdWt = await worktreeManager.createWorktree({
      repoCwd: cwd,
      scope: compiled.scope,
    });
    const cleanup = async () => {
      await worktreeManager
        .removeWorktree({ repoCwd: cwd, worktreePath: createdWt.worktreePath, force: true })
        .catch(() => {});
    };
    try {
      assertNotDraining();
      const wtAttach: WorktreeAttachment = {
        ...createdWt,
        sourceCheckoutRoot: probed.checkoutRoot,
      };
      const started = engine.startMultiMemberCase(
        {
          caseId,
          requestId,
          instanceId: engine.instanceId,
          projectId,
          projectRoot: probed.checkoutRoot,
          frozenCwd: foldedCwd,
          workspace: {
            cwd: createdWt.worktreeCwd,
            checkoutRoot: createdWt.checkoutRoot,
            checkoutKey: createdWt.checkoutKey,
            repoKey: createdWt.repoKey,
            cwdRel: createdWt.cwdRel,
            gitState: 'git',
          },
          workspaceKind: 'worktree',
          baseCommit: createdWt.baseline.commitRef,
          workspaceLifecycleExtra: {
            worktreePath: createdWt.worktreePath,
            worktreeCwd: createdWt.worktreeCwd,
            cwdRel: createdWt.cwdRel,
            sourceCheckoutRoot: probed.checkoutRoot,
            ...(compiled.scope ? { scope: [...compiled.scope] } : {}),
          },
          planInput,
          compiledPlan: compiled,
          canonicalIntentOverride: canonicalIntentOnly,
          controlIntentMeta,
          runIdsByMember,
          executionSnapshotsByMember,
          memoryKeysByMember: buildMemoryKeysByMember(createdWt.checkoutKey, projectId),
          effectiveEphemeralByMember,
          ...(resolvedSources ? { resolvedSources } : {}),
          actorSubject: planInput.actorSubject,
          conversationId: planInput.conversationId,
        },
        wtAttach,
      );
      if (started.replayed) await cleanup();
      return started;
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  return engine.startMultiMemberCase({
    caseId,
    requestId,
    instanceId: engine.instanceId,
    projectId,
    projectRoot: probed.checkoutRoot,
    frozenCwd: foldedCwd,
    workspace: probed,
    workspaceKind: 'direct',
    workspaceLifecycleExtra: {
      cwdRel: probed.cwdRel,
      worktreeCwd: probed.cwd,
    },
    planInput,
    compiledPlan: compiled,
    canonicalIntentOverride: canonicalIntentOnly,
    controlIntentMeta,
    runIdsByMember,
    executionSnapshotsByMember,
    memoryKeysByMember: buildMemoryKeysByMember(probed.checkoutKey, projectId),
    effectiveEphemeralByMember,
    ...(resolvedSources ? { resolvedSources } : {}),
    actorSubject: planInput.actorSubject,
    conversationId: planInput.conversationId,
  });
}

const RESUME_CASE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'action',
  'requestId',
  'caseId',
  'expectedRevision',
  'next',
  'message',
  'messageScope',
  'historyScope',
  'extraRuns',
  'targetMembers',
  'reason',
]);

export function parseResumeCaseInput(input: Record<string, unknown>): {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision: number;
  readonly next?: ResumeNextAction;
  readonly message?: string;
  readonly messageScope?: ResumeMessageScope;
  readonly historyScope?: ResumeHistoryScope;
  readonly extraRuns?: number;
  readonly targetMembers?: readonly string[];
  readonly reason?: string;
} {
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined && !RESUME_CASE_ALLOWED_KEYS.has(key)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `case resume 不接受字段 "${key}"。`,
        { reason: key === 'mode' ? 'resume_mode_forbidden' : 'invalid_resume_field' },
      );
    }
  }
  const requestId = asOptStr(input['requestId']) ?? `req-${crypto.randomUUID()}`;
  const caseId = asOptStr(input['caseId']);
  if (!caseId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case resume 必须指定 caseId。');
  }
  const expectedRevision = asOptNum(input['expectedRevision']);
  if (expectedRevision === undefined || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case resume 必须提供 expectedRevision >= 1。');
  }
  let message: string | undefined;
  if (Object.prototype.hasOwnProperty.call(input, 'message') && input['message'] !== undefined) {
    if (typeof input['message'] !== 'string') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'resume.message 必须为字符串。', {
        reason: 'invalid_message',
      });
    }
    message = input['message'];
  }
  let messageScope: ResumeMessageScope | undefined;
  if (
    Object.prototype.hasOwnProperty.call(input, 'messageScope') &&
    input['messageScope'] !== undefined
  ) {
    if (!isResumeMessageScope(input['messageScope'])) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        '无效的 resume.messageScope（仅允许 turn / public / brief）。',
        { reason: 'invalid_message_scope' },
      );
    }
    messageScope = input['messageScope'];
  }
  let historyScope: ResumeHistoryScope | undefined;
  if (
    Object.prototype.hasOwnProperty.call(input, 'historyScope') &&
    input['historyScope'] !== undefined
  ) {
    if (!isResumeHistoryScope(input['historyScope'])) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `无效的 resume.historyScope：${String(input['historyScope'])}（仅允许 self_only）。`,
        { reason: 'invalid_history_scope' },
      );
    }
    historyScope = input['historyScope'];
  }
  return {
    requestId,
    caseId,
    expectedRevision,
    next: asOptStr(input['next']) as ResumeNextAction | undefined,
    ...(message !== undefined ? { message } : {}),
    ...(messageScope !== undefined ? { messageScope } : {}),
    ...(historyScope !== undefined ? { historyScope } : {}),
    extraRuns: asOptNum(input['extraRuns']),
    targetMembers: asOptStrArr(input['targetMembers']),
    reason: asOptStr(input['reason']),
  };
}
